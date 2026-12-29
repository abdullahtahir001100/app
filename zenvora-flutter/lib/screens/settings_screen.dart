import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../theme/zenvora_theme.dart';
import 'login_screen.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  Map<String, String> _user = {};
  String _localAvatarPath = '';
  String _pairingToken = '';
  String _pairingUserId = '';

  String _dbUri = '';
  String _cloudName = '';
  String _cloudKey = '';
  String _cloudSecret = '';

  @override
  void initState() {
    super.initState();
    _loadAll();
  }

  Future<void> _loadAll() async {
    final u = await ServerConfig.getUserMeta();
    final localAvatar = await ServerConfig.getLocalAvatarPath();
    if (mounted) {
      setState(() {
        _user = u;
        _localAvatarPath = localAvatar;
      });
    }

    try {
      final me = await ApiClient.fetchMe();
      if (me['user'] is Map && mounted) {
        final usr = Map<String, dynamic>.from(me['user'] as Map);
        setState(() {
          _pairingToken = (usr['pairingToken'] ?? '').toString();
          _pairingUserId = (usr['pairingUserId'] ?? '').toString();
        });
      }
    } catch (_) {}

    try {
      final dbRes = await ApiClient.getDbConfig();
      final dbCfg = dbRes['dbConfig'] is Map ? dbRes['dbConfig'] as Map : dbRes;
      if (mounted) {
        _dbUri = (dbCfg['mongoUri'] ?? dbCfg['uri'] ?? dbCfg['url'] ?? '').toString();
      }
    } catch (_) {}

    try {
      final clRes = await ApiClient.getCloudinaryConfig();
      final clCfg = clRes['cloudinaryConfig'] is Map ? clRes['cloudinaryConfig'] as Map : clRes;
      if (mounted) {
        _cloudName = (clCfg['cloudName'] ?? '').toString();
        _cloudKey = (clCfg['apiKey'] ?? '').toString();
        _cloudSecret = (clCfg['apiSecret'] ?? '').toString();
      }
    } catch (_) {}
  }

  Future<void> _pickLocalAvatar() async {
    try {
      final path = await const MethodChannel('com.zenvora.app/browser')
          .invokeMethod<String>('pickImage');
      if (path != null && path.isNotEmpty) {
        await ServerConfig.setLocalAvatarPath(path);
        PaintingBinding.instance.imageCache.clear();
        if (mounted) {
          setState(() => _localAvatarPath = path);
          _toast('Profile photo saved to mobile storage.');
        }
      }
    } catch (_) {
      _toast('Could not pick image.');
    }
  }

  Future<void> _logout() async {
    await ServerConfig.clearSession();
    if (!mounted) return;
    Navigator.of(context).pushAndRemoveUntil(
      MaterialPageRoute(builder: (_) => const LoginScreen()),
      (_) => false,
    );
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(msg), behavior: SnackBarBehavior.floating, duration: const Duration(seconds: 2)),
    );
  }

  void _openProfileSheet() {
    final name = (_user['name'] ?? '').trim().isNotEmpty ? _user['name']!.trim() : 'Zenvora User';
    final email = (_user['email'] ?? '-').trim();
    final role = (_user['role'] ?? 'user').trim().toUpperCase();
    final id = (_user['id'] ?? '-').trim();

    showModalBottomSheet<void>(
      context: context,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => SafeArea(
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
                  decoration: BoxDecoration(color: ZenvoraTheme.border, borderRadius: BorderRadius.circular(99)),
                ),
              ),
              const Text('Profile Details', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
              const SizedBox(height: 14),
              _detailLine('Name', name),
              _detailLine('Email', email),
              _detailLine('Role', role),
              _detailLine('User ID', id),
            ],
          ),
        ),
      ),
    );
  }

  Widget _detailLine(String k, String v) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 7),
      child: Row(
        children: [
          SizedBox(width: 90, child: Text(k, style: const TextStyle(fontSize: 13, color: ZenvoraTheme.muted))),
          Expanded(
            child: Text(
              v,
              textAlign: TextAlign.right,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg),
            ),
          ),
        ],
      ),
    );
  }

  void _openPairingTokensSheet() {
    final tokenCtrl = TextEditingController(text: _pairingToken);
    final userIdCtrl = TextEditingController(text: _pairingUserId);
    String? errorMsg;
    bool busy = false;

    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) => SafeArea(
          child: Padding(
            padding: EdgeInsets.fromLTRB(20, 14, 20, MediaQuery.of(ctx).viewInsets.bottom + 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 38,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 14),
                    decoration: BoxDecoration(color: ZenvoraTheme.border, borderRadius: BorderRadius.circular(99)),
                  ),
                ),
                const Text('Pairing Tokens', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                const SizedBox(height: 4),
                const Text(
                  'Both tokens must be unique. If already taken by another user, pick different ones.',
                  style: TextStyle(fontSize: 12, color: ZenvoraTheme.muted),
                ),
                const SizedBox(height: 14),
                TextField(
                  controller: tokenCtrl,
                  decoration: InputDecoration(
                    labelText: 'Pairing Token',
                    hintText: 'ZV-123456',
                    border: const OutlineInputBorder(),
                    isDense: true,
                    suffixIcon: IconButton(
                      icon: const Icon(Icons.copy_rounded, size: 18),
                      onPressed: () {
                        Clipboard.setData(ClipboardData(text: tokenCtrl.text.trim()));
                        _toast('Pairing token copied.');
                      },
                    ),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: userIdCtrl,
                  decoration: InputDecoration(
                    labelText: 'Pairing User ID',
                    hintText: 'USR-12345678',
                    border: const OutlineInputBorder(),
                    isDense: true,
                    suffixIcon: IconButton(
                      icon: const Icon(Icons.copy_rounded, size: 18),
                      onPressed: () {
                        Clipboard.setData(ClipboardData(text: userIdCtrl.text.trim()));
                        _toast('Pairing user ID copied.');
                      },
                    ),
                  ),
                ),
                if (errorMsg != null) ...[
                  const SizedBox(height: 10),
                  Text(errorMsg!, style: const TextStyle(fontSize: 12.5, color: ZenvoraTheme.rose, fontWeight: FontWeight.w600)),
                ],
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: busy
                            ? null
                            : () async {
                                setModalState(() {
                                  busy = true;
                                  errorMsg = null;
                                });
                                try {
                                  final res = await ApiClient.rotatePairingToken();
                                  final u = res['user'] is Map ? res['user'] as Map : res;
                                  final pt = (res['pairingToken'] ?? u['pairingToken'] ?? '').toString();
                                  final puid = (res['pairingUserId'] ?? u['pairingUserId'] ?? '').toString();
                                  tokenCtrl.text = pt;
                                  userIdCtrl.text = puid;
                                  if (mounted) {
                                    setState(() {
                                      _pairingToken = pt;
                                      _pairingUserId = puid;
                                    });
                                  }
                                  _toast('New pairing tokens generated.');
                                } catch (e) {
                                  setModalState(() => errorMsg = e.toString());
                                } finally {
                                  setModalState(() => busy = false);
                                }
                              },
                        icon: const Icon(Icons.refresh_rounded, size: 17),
                        label: const Text('Auto Generate'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: ElevatedButton(
                        onPressed: busy
                            ? null
                            : () async {
                                final pt = tokenCtrl.text.trim();
                                final puid = userIdCtrl.text.trim();
                                if (pt.isEmpty || puid.isEmpty) {
                                  setModalState(() => errorMsg = 'Both pairing token and user ID are required.');
                                  return;
                                }
                                setModalState(() {
                                  busy = true;
                                  errorMsg = null;
                                });
                                try {
                                  final res = await ApiClient.updatePairingTokens(pt, puid);
                                  if (res['success'] == true) {
                                    if (mounted) {
                                      setState(() {
                                        _pairingToken = pt;
                                        _pairingUserId = puid;
                                      });
                                    }
                                    if (ctx.mounted) Navigator.pop(ctx);
                                    _toast('Pairing tokens updated.');
                                  } else {
                                    setModalState(() => errorMsg = (res['message'] ?? 'Already taken — choose another.').toString());
                                  }
                                } catch (e) {
                                  setModalState(() => errorMsg = 'Already taken by another user. Please choose different tokens.');
                                } finally {
                                  setModalState(() => busy = false);
                                }
                              },
                        style: ElevatedButton.styleFrom(
                          backgroundColor: ZenvoraTheme.fg,
                          foregroundColor: Colors.white,
                        ),
                        child: Text(busy ? 'Saving...' : 'Save Tokens'),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _openDbConfigSheet() {
    String dbType = _dbUri.startsWith('mongodb') ? 'mongo' : 'sql';
    String sqlMode = 'string'; // 'string' | 'config'
    final strCtrl = TextEditingController(text: _dbUri);
    final hostCtrl = TextEditingController(text: '127.0.0.1');
    final portCtrl = TextEditingController(text: '5432');
    final dbNameCtrl = TextEditingController(text: 'zenvora');
    final userCtrl = TextEditingController(text: 'postgres');
    final passCtrl = TextEditingController();
    bool saving = false;

    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(24))),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) => SafeArea(
          child: SingleChildScrollView(
            padding: EdgeInsets.fromLTRB(20, 14, 20, MediaQuery.of(ctx).viewInsets.bottom + 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 38,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 14),
                    decoration: BoxDecoration(color: ZenvoraTheme.border, borderRadius: BorderRadius.circular(99)),
                  ),
                ),
                const Text('Database Configuration', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                const SizedBox(height: 12),
                SegmentedButton<String>(
                  segments: const [
                    ButtonSegment(value: 'sql', label: Text('SQL')),
                    ButtonSegment(value: 'mongo', label: Text('MongoDB')),
                  ],
                  selected: {dbType},
                  onSelectionChanged: (s) => setModalState(() => dbType = s.first),
                ),
                const SizedBox(height: 12),
                if (dbType == 'sql') ...[
                  SegmentedButton<String>(
                    segments: const [
                      ButtonSegment(value: 'string', label: Text('Connection String')),
                      ButtonSegment(value: 'config', label: Text('Config')),
                    ],
                    selected: {sqlMode},
                    onSelectionChanged: (s) => setModalState(() => sqlMode = s.first),
                  ),
                  const SizedBox(height: 12),
                  if (sqlMode == 'string')
                    TextField(
                      controller: strCtrl,
                      decoration: const InputDecoration(
                        labelText: 'SQL Connection String',
                        hintText: 'postgres://user:pass@host:5432/zenvora',
                        border: OutlineInputBorder(),
                        isDense: true,
                      ),
                    )
                  else ...[
                    Row(
                      children: [
                        Expanded(
                          flex: 3,
                          child: TextField(
                            controller: hostCtrl,
                            decoration: const InputDecoration(labelText: 'Host', border: OutlineInputBorder(), isDense: true),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          flex: 1,
                          child: TextField(
                            controller: portCtrl,
                            keyboardType: TextInputType.number,
                            decoration: const InputDecoration(labelText: 'Port', border: OutlineInputBorder(), isDense: true),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    TextField(
                      controller: dbNameCtrl,
                      decoration: const InputDecoration(labelText: 'Database Name', border: OutlineInputBorder(), isDense: true),
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            controller: userCtrl,
                            decoration: const InputDecoration(labelText: 'Username', border: OutlineInputBorder(), isDense: true),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: TextField(
                            controller: passCtrl,
                            obscureText: true,
                            decoration: const InputDecoration(labelText: 'Password', border: OutlineInputBorder(), isDense: true),
                          ),
                        ),
                      ],
                    ),
                  ],
                ] else ...[
                  TextField(
                    controller: strCtrl,
                    decoration: const InputDecoration(
                      labelText: 'MongoDB URI',
                      hintText: 'mongodb://user:pass@host:27017/zenvora',
                      border: OutlineInputBorder(),
                      isDense: true,
                    ),
                  ),
                ],
                const SizedBox(height: 14),
                ElevatedButton(
                  onPressed: saving
                      ? null
                      : () async {
                          setModalState(() => saving = true);
                          try {
                            final payload = <String, dynamic>{'dbType': dbType};
                            if (dbType == 'sql' && sqlMode == 'config') {
                              final host = hostCtrl.text.trim();
                              final port = portCtrl.text.trim();
                              final db = dbNameCtrl.text.trim();
                              final u = userCtrl.text.trim();
                              final p = passCtrl.text.trim();
                              final auth = p.isNotEmpty ? '$u:$p@' : (u.isNotEmpty ? '$u@' : '');
                              final built = 'postgres://$auth$host:${port.isEmpty ? '5432' : port}/$db';
                              payload['mode'] = 'config';
                              payload['host'] = host;
                              payload['port'] = port;
                              payload['database'] = db;
                              payload['username'] = u;
                              payload['password'] = p;
                              payload['uri'] = built;
                              _dbUri = built;
                            } else {
                              final uri = strCtrl.text.trim();
                              payload['mode'] = 'string';
                              payload['uri'] = uri;
                              if (dbType == 'mongo') payload['mongoUri'] = uri;
                              _dbUri = uri;
                            }
                            await ApiClient.saveDbConfig(payload);
                            if (ctx.mounted) Navigator.pop(ctx);
                            _toast('Database config saved.');
                          } catch (_) {
                            _toast('Failed to save database config.');
                          } finally {
                            setModalState(() => saving = false);
                          }
                        },
                  style: ElevatedButton.styleFrom(backgroundColor: const Color(0xFF0EA5E9), foregroundColor: Colors.white),
                  child: Text(saving ? 'Saving...' : 'Save Database Config'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _openCloudinarySheet() {
    final nameCtrl = TextEditingController(text: _cloudName);
    final keyCtrl = TextEditingController(text: _cloudKey);
    final secretCtrl = TextEditingController(text: _cloudSecret);
    bool saving = false;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(24))),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) => SafeArea(
          child: Padding(
            padding: EdgeInsets.fromLTRB(20, 14, 20, MediaQuery.of(ctx).viewInsets.bottom + 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 38,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 14),
                    decoration: BoxDecoration(color: ZenvoraTheme.border, borderRadius: BorderRadius.circular(99)),
                  ),
                ),
                const Text('Cloudinary Storage', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                const SizedBox(height: 12),
                TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(labelText: 'Cloud Name', border: OutlineInputBorder(), isDense: true),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: keyCtrl,
                  decoration: const InputDecoration(labelText: 'API Key', border: OutlineInputBorder(), isDense: true),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: secretCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(labelText: 'API Secret', border: OutlineInputBorder(), isDense: true),
                ),
                const SizedBox(height: 14),
                ElevatedButton(
                  onPressed: saving
                      ? null
                      : () async {
                          setModalState(() => saving = true);
                          try {
                            await ApiClient.saveCloudinaryConfig({
                              'cloudName': nameCtrl.text.trim(),
                              'apiKey': keyCtrl.text.trim(),
                              'apiSecret': secretCtrl.text.trim(),
                            });
                            _cloudName = nameCtrl.text.trim();
                            _cloudKey = keyCtrl.text.trim();
                            _cloudSecret = secretCtrl.text.trim();
                            if (ctx.mounted) Navigator.pop(ctx);
                            _toast('Cloudinary config saved.');
                          } catch (_) {
                            _toast('Failed to save Cloudinary config.');
                          } finally {
                            setModalState(() => saving = false);
                          }
                        },
                  style: ElevatedButton.styleFrom(backgroundColor: ZenvoraTheme.fg, foregroundColor: Colors.white),
                  child: Text(saving ? 'Saving...' : 'Save Cloudinary'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _sectionLabel(String title) {
    return Padding(
      padding: const EdgeInsets.only(left: 4, bottom: 8),
      child: Text(
        title,
        style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg),
      ),
    );
  }

  Widget _groupedCard(List<Widget> rows) {
    return Container(
      decoration: BoxDecoration(
        color: ZenvoraTheme.card,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: ZenvoraTheme.border.withValues(alpha: 0.55)),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (var i = 0; i < rows.length; i++) ...[
            rows[i],
            if (i < rows.length - 1)
              Divider(
                height: 1,
                thickness: 0.7,
                indent: 16,
                endIndent: 16,
                color: ZenvoraTheme.border.withValues(alpha: 0.55),
              ),
          ],
        ],
      ),
    );
  }

  Widget _settingsRow(String title, {String? subtitle, VoidCallback? onTap}) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 15),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w500, color: ZenvoraTheme.fg),
                  ),
                  if (subtitle != null && subtitle.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: ZenvoraTheme.muted),
                    ),
                  ],
                ],
              ),
            ),
            const Icon(Icons.chevron_right_rounded, size: 20, color: ZenvoraTheme.muted),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final name = (_user['name'] ?? '').trim().isNotEmpty ? _user['name']!.trim() : 'Zenvora User';
    final email = (_user['email'] ?? '').trim();
    final avatarUrl = (_user['avatarUrl'] ?? '').trim();
    final hasLocalFile = _localAvatarPath.isNotEmpty && File(_localAvatarPath).existsSync();
    final initials = name
        .split(RegExp(r'\s+'))
        .where((s) => s.isNotEmpty)
        .take(2)
        .map((s) => s[0].toUpperCase())
        .join();

    return Container(
      color: ZenvoraTheme.bg,
      child: SafeArea(
        bottom: false,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(18, 14, 18, 112),
          children: [
            const Text(
              'Settings',
              style: TextStyle(fontSize: 28, fontWeight: FontWeight.w800, letterSpacing: -0.5, color: ZenvoraTheme.fg),
            ),
            const SizedBox(height: 16),

            // Top Profile Banner Row (like screenshot top item)
            _groupedCard([
              InkWell(
                onTap: _pickLocalAvatar,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                  child: Row(
                    children: [
                      Stack(
                        children: [
                          Container(
                            width: 48,
                            height: 48,
                            decoration: BoxDecoration(
                              color: ZenvoraTheme.fg,
                              shape: BoxShape.circle,
                              border: Border.all(color: ZenvoraTheme.border),
                            ),
                            clipBehavior: Clip.antiAlias,
                            child: hasLocalFile
                                ? Image.file(File(_localAvatarPath), key: ValueKey(_localAvatarPath), fit: BoxFit.cover)
                                : (avatarUrl.isNotEmpty
                                    ? Image.network(
                                        avatarUrl,
                                        fit: BoxFit.cover,
                                        errorBuilder: (_, __, ___) => Center(
                                          child: Text(
                                            initials.isEmpty ? 'Z' : initials,
                                            style: const TextStyle(color: ZenvoraTheme.bg, fontWeight: FontWeight.w700, fontSize: 16),
                                          ),
                                        ),
                                      )
                                    : Center(
                                        child: Text(
                                          initials.isEmpty ? 'Z' : initials,
                                          style: const TextStyle(color: ZenvoraTheme.bg, fontWeight: FontWeight.w700, fontSize: 16),
                                        ),
                                      )),
                          ),
                          Positioned(
                            right: 0,
                            bottom: 0,
                            child: Container(
                              width: 18,
                              height: 18,
                              decoration: BoxDecoration(
                                color: const Color(0xFF0EA5E9),
                                shape: BoxShape.circle,
                                border: Border.all(color: Colors.white, width: 1.5),
                              ),
                              child: const Icon(Icons.camera_alt_rounded, size: 9.5, color: Colors.white),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(width: 14),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(name, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg)),
                            if (email.isNotEmpty)
                              Text(email, style: const TextStyle(fontSize: 12.5, color: ZenvoraTheme.muted)),
                          ],
                        ),
                      ),
                      const Icon(Icons.chevron_right_rounded, size: 20, color: ZenvoraTheme.muted),
                    ],
                  ),
                ),
              ),
            ]),

            const SizedBox(height: 22),
            _sectionLabel('General'),
            _groupedCard([
              _settingsRow('Contact details', subtitle: email, onTap: _openProfileSheet),
              _settingsRow('Profile photo', subtitle: hasLocalFile ? 'Saved on mobile storage' : 'Tap to choose from phone', onTap: _pickLocalAvatar),
            ]),

            const SizedBox(height: 22),
            _sectionLabel('Server & Storage'),
            _groupedCard([
              _settingsRow('Database configuration', subtitle: _dbUri.isNotEmpty ? _dbUri : 'Configure database URI', onTap: _openDbConfigSheet),
              _settingsRow('Cloudinary media', subtitle: _cloudName.isNotEmpty ? _cloudName : 'Configure cloud storage', onTap: _openCloudinarySheet),
            ]),

            const SizedBox(height: 22),
            _sectionLabel('Privacy and Security'),
            _groupedCard([
              _settingsRow(
                'Pairing tokens',
                subtitle: _pairingToken.isNotEmpty ? '$_pairingToken  •  $_pairingUserId' : 'Manage 2 pairing credentials',
                onTap: _openPairingTokensSheet,
              ),
            ]),

            const SizedBox(height: 22),
            SizedBox(
              width: double.infinity,
              height: 50,
              child: ElevatedButton(
                onPressed: _logout,
                style: ElevatedButton.styleFrom(
                  backgroundColor: const Color(0xFF111113),
                  foregroundColor: Colors.white,
                  elevation: 0,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                ),
                child: const Text('Sign out', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
