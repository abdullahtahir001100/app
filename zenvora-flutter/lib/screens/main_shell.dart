import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/auth_layout.dart';
import '../widgets/offline_status.dart';
import 'camera_screen.dart';
import 'dashboard_screen.dart';
import 'files_screen.dart';
import 'logs_notifications_screen.dart';
import 'mcp_screen.dart';
import 'notifications_screen.dart';
import 'phone_screen.dart';
import 'screen_monitor_screen.dart';
import 'settings_screen.dart';
import 'shell_screen.dart';
import 'usage_screen.dart';

class MainShell extends StatefulWidget {
  const MainShell({super.key});

  @override
  State<MainShell> createState() => _MainShellState();
}

class _MainShellState extends State<MainShell> {
  int _index = 0;
  List<Map<String, dynamic>> _devices = [];
  String? _selectedDeviceId;
  StreamSubscription<Map<String, dynamic>>? _wsSub;
  final _mcpKey = GlobalKey<McpScreenState>();

  @override
  void initState() {
    super.initState();
    if (ServerConfig.memoryDevices != null && ServerConfig.memoryDevices!.isNotEmpty) {
      _devices = ServerConfig.memoryDevices!;
      _pickDefaultDevice(_devices);
    }
    ZenvoraWsClient.instance.connectGateway();
    _wsSub = ZenvoraWsClient.instance.events.listen(_handleWsEvent);
    _loadDevices();
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    super.dispose();
  }

  void _handleWsEvent(Map<String, dynamic> ev) {
    final type = (ev['type'] ?? '').toString();
    if (type == 'device_online' || type == 'device_offline') {
      final devId = (ev['deviceId'] ?? ev['id'] ?? '').toString();
      if (devId.isEmpty || !mounted) return;
      final newStatus = type == 'device_online' ? 'online' : 'offline';
      setState(() {
        final idx = _devices.indexWhere((d) => d['deviceId'].toString() == devId);
        if (idx >= 0) {
          _devices = List<Map<String, dynamic>>.from(_devices);
          _devices[idx] = {..._devices[idx], 'status': newStatus};
        } else if (type == 'device_online') {
          _loadDevices();
        }
      });
    } else if (type == 'device_list_update' || (type == 'sys_ack' && ev['devices'] is List)) {
      final raw = ev['devices'];
      if (raw is List && mounted) {
        final parsed = raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
        if (parsed.isNotEmpty) {
          setState(() {
            _devices = parsed;
            _pickDefaultDevice(parsed);
          });
        }
      } else {
        _loadDevices();
      }
    }
  }

  void _pickDefaultDevice(List<Map<String, dynamic>> list) {
    if (list.isEmpty) return;
    if (_selectedDeviceId != null && list.any((d) => d['deviceId'] == _selectedDeviceId)) return;
    final onlineDev = list.firstWhere(
      (d) => d['status'] == 'online',
      orElse: () => list.first,
    );
    _selectedDeviceId = onlineDev['deviceId'].toString();
  }

  Future<void> _loadDevices() async {
    try {
      final list = await ApiClient.listDevices();
      if (mounted) {
        setState(() {
          _devices = list;
          _pickDefaultDevice(list);
        });
      }
    } catch (_) {}
  }

  void _setTab(int i) {
    setState(() => _index = i);
  }

  void _openTool(String deviceId, int tabIndex) {
    if (_devices.isEmpty && ServerConfig.memoryDevices != null) {
      _devices = ServerConfig.memoryDevices!;
    }
    _selectedDeviceId = deviceId;
    _setTab(tabIndex);
    _loadDevices();
  }

  void _openNotifications() {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => NotificationsScreen(selectedDeviceId: _selectedDeviceId),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isWide = MediaQuery.of(context).size.shortestSide >= 600;
    final pages = [
      DashboardScreen(
        selectedDeviceId: _selectedDeviceId,
        onOpenTool: _openTool,
        onOpenLogs: _openNotifications,
        onSelectDevice: (id) {
          if (_selectedDeviceId != id) {
            setState(() => _selectedDeviceId = id);
          }
        },
      ),
      ScreenMonitorScreen(
        devices: _devices,
        selectedDeviceId: _selectedDeviceId,
        onSelectDevice: (id) => setState(() => _selectedDeviceId = id),
        onOpenLogs: _openNotifications,
      ),
      CameraScreen(
        devices: _devices,
        selectedDeviceId: _selectedDeviceId,
        onSelectDevice: (id) => setState(() => _selectedDeviceId = id),
        onOpenLogs: _openNotifications,
      ),
      FilesScreen(
        devices: _devices,
        selectedDeviceId: _selectedDeviceId,
        onSelectDevice: (id) => setState(() => _selectedDeviceId = id),
        onOpenLogs: _openNotifications,
      ),
      ShellScreen(
        devices: _devices,
        selectedDeviceId: _selectedDeviceId,
        onSelectDevice: (id) => setState(() => _selectedDeviceId = id),
      ),
      LogsNotificationsScreen(
        selectedDeviceId: _selectedDeviceId,
        onOpenNotifications: _openNotifications,
      ),
      PhoneScreen(selectedDeviceId: _selectedDeviceId, onOpenLogs: _openNotifications),
      UsageScreen(selectedDeviceId: _selectedDeviceId, onOpenNotifications: _openNotifications),
      McpScreen(key: _mcpKey, selectedDeviceId: _selectedDeviceId, onOpenNotifications: _openNotifications),
      const SettingsScreen(),
    ];

    const navItems = [
      (Icons.dashboard, 'Dashboard'),
      (Icons.visibility, 'Screen'),
      (Icons.camera_alt, 'Camera'),
      (Icons.folder, 'Files'),
      (Icons.terminal, 'Shell'),
      (Icons.insights, 'Activity'),
      (Icons.phone_in_talk, 'Phone'),
      (Icons.donut_large, 'Usage'),
      (Icons.hub, 'MCP'),
      (Icons.settings, 'Settings'),
    ];

    if (isWide) {
      return Scaffold(
        body: Row(
          children: [
            NavigationRail(
              selectedIndex: _index,
              onDestinationSelected: (i) => setState(() => _index = i),
              extended: true,
              backgroundColor: ZenvoraTheme.surface,
              leading: const Padding(
                padding: EdgeInsets.symmetric(vertical: 20, horizontal: 12),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    ZenvoraLogo(size: 32),
                    SizedBox(width: 10),
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text('Zenvora', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
                        Text('Remote Device Control', style: TextStyle(fontSize: 10, color: ZenvoraTheme.muted)),
                      ],
                    ),
                  ],
                ),
              ),
              destinations: navItems
                  .map((e) => NavigationRailDestination(icon: Icon(e.$1, size: 18), label: Text(e.$2)))
                  .toList(),
            ),
            const VerticalDivider(width: 1, color: ZenvoraTheme.border),
            Expanded(child: pages[_index]),
          ],
        ),
      );
    }

    return Scaffold(
      extendBody: _index == 4,
      appBar: null,
      body: pages[_index],
      bottomNavigationBar: MediaQuery.of(context).orientation == Orientation.landscape
          ? null
          : _FloatingPillFooter(
              selectedIndex: _index,
              onSelect: _setTab,
              onMoreTap: () {
                if (_index == 8) {
                  _mcpKey.currentState?.openCreateTokenModal();
                } else {
                  _showDeployAgentModal(context);
                }
              },
            ),
    );
  }

  void _showDeployAgentModal(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _RoundedSheetContainer(
        title: 'Deploy Agent',
        subtitle: 'Choose platform to install Zenvora Agent',
        child: Padding(
          padding: const EdgeInsets.only(top: 10, bottom: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              _CircleActionBtn(
                icon: Icons.window_rounded,
                color: const Color(0xFF0EA5E9),
                onTap: () {
                  Navigator.pop(ctx);
                  _showWindowsModeModal(context);
                },
              ),
              _CircleActionBtn(
                icon: Icons.terminal_rounded,
                color: const Color(0xFF334155),
                onTap: () {
                  Navigator.pop(ctx);
                  _showCliModal(
                    context,
                    platform: 'linux',
                    title: 'Linux CLI',
                    subtitle: 'Paste in your Linux terminal',
                  );
                },
              ),
              _CircleActionBtn(
                icon: Icons.laptop_mac_rounded,
                color: const Color(0xFF111113),
                onTap: () {
                  Navigator.pop(ctx);
                  _showCliModal(
                    context,
                    platform: 'mac',
                    title: 'macOS CLI',
                    subtitle: 'Paste in macOS Terminal',
                  );
                },
              ),
              _CircleActionBtn(
                icon: Icons.android_rounded,
                color: const Color(0xFF16A34A),
                onTap: () {
                  Navigator.pop(ctx);
                  _showDownloadVariantModal(
                    context,
                    platform: 'android',
                    title: 'Android Agent',
                    subtitle: 'Downloads directly to your phone Downloads folder',
                    fullLabel: 'Full APK',
                    autoLabel: 'Auto-Config',
                    fullFileName: 'Zenvora-full.apk',
                    autoFileName: 'Zenvora-autoconfig.apk',
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showWindowsModeModal(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _RoundedSheetContainer(
        title: 'Windows Agent',
        subtitle: 'Select installer mode',
        child: Padding(
          padding: const EdgeInsets.only(top: 10, bottom: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              _CircleActionBtn(
                icon: Icons.desktop_windows_rounded,
                label: 'GUI',
                color: const Color(0xFF0EA5E9),
                onTap: () {
                  Navigator.pop(ctx);
                  _showDownloadVariantModal(
                    context,
                    platform: 'windows',
                    title: 'Windows GUI',
                    subtitle: 'Downloads installer to your phone Downloads folder',
                    fullLabel: 'Full GUI',
                    autoLabel: 'Auto-Config',
                    fullFileName: 'ZenvoraAgent-win.exe',
                    autoFileName: 'ZenvoraAgent-win-autoconfig.exe',
                  );
                },
              ),
              _CircleActionBtn(
                icon: Icons.code_rounded,
                label: 'CLI',
                color: const Color(0xFF111113),
                onTap: () {
                  Navigator.pop(ctx);
                  _showCliModal(
                    context,
                    platform: 'windows',
                    title: 'Windows CLI',
                    subtitle: 'Paste in Windows PowerShell',
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showDownloadVariantModal(
    BuildContext context, {
    required String platform,
    required String title,
    required String subtitle,
    required String fullLabel,
    required String autoLabel,
    required String fullFileName,
    required String autoFileName,
  }) {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _RoundedSheetContainer(
        title: title,
        subtitle: subtitle,
        child: Padding(
          padding: const EdgeInsets.only(top: 10, bottom: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              _CircleActionBtn(
                icon: Icons.download_rounded,
                label: fullLabel,
                color: const Color(0xFF0EA5E9),
                onTap: () {
                  Navigator.pop(ctx);
                  _downloadAgentToDownloads(
                    platform: platform,
                    autoConfig: false,
                    fileName: fullFileName,
                  );
                },
              ),
              _CircleActionBtn(
                icon: Icons.auto_fix_high_rounded,
                label: autoLabel,
                color: const Color(0xFF16A34A),
                onTap: () {
                  Navigator.pop(ctx);
                  _downloadAgentToDownloads(
                    platform: platform,
                    autoConfig: true,
                    fileName: autoFileName,
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _downloadAgentToDownloads({
    required String platform,
    required bool autoConfig,
    required String fileName,
  }) async {
    if (!mounted) return;
    showZenvoraOfflinePopup(
      context,
      title: 'Downloading',
      message: fileName,
      icon: Icons.download_rounded,
      accent: const Color(0xFF0EA5E9),
    );
    try {
      final baseUrl = (await ServerConfig.getServerUrl()).replaceAll(RegExp(r'/$'), '');
      final queryParams = <String, String>{
        'platform': platform,
        'variant': 'full',
      };
      if (autoConfig) {
        final me = await ApiClient.fetchMe();
        final user = me['user'] is Map ? Map<String, dynamic>.from(me['user']) : <String, dynamic>{};
        final pairingToken = (user['pairingToken'] ?? '').toString().trim();
        final pairingUserId = (user['pairingUserId'] ?? user['id'] ?? '').toString().trim();
        queryParams['autoConfig'] = '1';
        if (pairingToken.isNotEmpty) queryParams['pairingToken'] = pairingToken;
        if (pairingUserId.isNotEmpty) queryParams['userId'] = pairingUserId;
        queryParams['serverUrl'] = baseUrl;
      }

      final uri = Uri.parse('$baseUrl/api/agent/download').replace(queryParameters: queryParams);
      final token = await ServerConfig.getToken();
      final req = http.Request('GET', uri);
      if (token != null && token.isNotEmpty) {
        req.headers['Authorization'] = 'Bearer $token';
      }

      final client = http.Client();
      try {
        final streamed = await client.send(req).timeout(const Duration(minutes: 2));
        if (streamed.statusCode < 200 || streamed.statusCode >= 300) {
          throw Exception('Server returned ${streamed.statusCode}');
        }

        Directory downloadDir = Directory('/storage/emulated/0/Download');
        if (!await downloadDir.exists()) {
          downloadDir = Directory('/sdcard/Download');
        }
        if (!await downloadDir.exists()) {
          downloadDir = Directory.systemTemp;
        }

        final outFile = File('${downloadDir.path}/$fileName');
        final sink = outFile.openWrite();
        await streamed.stream.pipe(sink);
        await sink.close();

        if (mounted) {
          showZenvoraOfflinePopup(
            context,
            title: 'Download Complete',
            message: 'Saved to Downloads/$fileName',
            icon: Icons.check_circle_outline_rounded,
            accent: const Color(0xFF16A34A),
          );
        }
      } finally {
        client.close();
      }
    } catch (e) {
      if (mounted) {
        showZenvoraOfflinePopup(
          context,
          title: 'Download Failed',
          message: e.toString().replaceFirst('Exception: ', ''),
          icon: Icons.error_outline_rounded,
          accent: const Color(0xFFEF4444),
        );
      }
    }
  }

  void _showCliModal(
    BuildContext context, {
    required String platform,
    required String title,
    required String subtitle,
  }) {
    bool loading = true;
    String? command;
    String? errorMsg;
    bool copied = false;
    bool started = false;

    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) {
          if (!started) {
            started = true;
            () async {
              try {
                final me = await ApiClient.fetchMe();
                final user = me['user'] is Map ? Map<String, dynamic>.from(me['user']) : <String, dynamic>{};
                final pairingToken = (user['pairingToken'] ?? '').toString().trim();
                final pairingUserId = (user['pairingUserId'] ?? user['id'] ?? '').toString().trim();
                if (pairingToken.isEmpty || pairingUserId.isEmpty) {
                  throw Exception('Pairing credentials missing. Check Settings.');
                }
                final res = await ApiClient.bootstrapAgent(
                  platform: platform,
                  pairingToken: pairingToken,
                  pairingUserId: pairingUserId,
                );
                final cmd = (res['command'] ?? res['commandCurl'] ?? '').toString().trim();
                if (cmd.isEmpty) throw Exception('Empty CLI command returned');
                if (ctx.mounted) {
                  setModalState(() {
                    command = cmd;
                    loading = false;
                  });
                }
              } catch (e) {
                if (ctx.mounted) {
                  setModalState(() {
                    errorMsg = e.toString().replaceFirst('Exception: ', '');
                    loading = false;
                  });
                }
              }
            }();
          }

          return _RoundedSheetContainer(
            title: title,
            subtitle: subtitle,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const SizedBox(height: 12),
                if (loading)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 28),
                    child: Center(
                      child: SizedBox(
                        width: 24,
                        height: 24,
                        child: CircularProgressIndicator(strokeWidth: 2.2, color: Color(0xFF0EA5E9)),
                      ),
                    ),
                  )
                else if (errorMsg != null)
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: const Color(0xFFFEF2F2),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: const Color(0xFFFECACA)),
                    ),
                    child: Text(
                      errorMsg!,
                      style: const TextStyle(fontSize: 12.5, color: Color(0xFFDC2626), fontWeight: FontWeight.w500),
                    ),
                  )
                else ...[
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: const Color(0xFF111113),
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: SelectableText(
                      command!,
                      style: const TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 12,
                        height: 1.45,
                        color: Color(0xFF38BDF8),
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                  const SizedBox(height: 14),
                  SizedBox(
                    height: 46,
                    child: ElevatedButton.icon(
                      onPressed: () {
                        Clipboard.setData(ClipboardData(text: command!));
                        setModalState(() => copied = true);
                        showZenvoraOfflinePopup(
                          context,
                          title: 'Copied',
                          message: 'CLI command copied to clipboard',
                          icon: Icons.check_rounded,
                          accent: const Color(0xFF16A34A),
                        );
                      },
                      style: ElevatedButton.styleFrom(
                        backgroundColor: copied ? const Color(0xFF16A34A) : const Color(0xFF0EA5E9),
                        foregroundColor: Colors.white,
                        elevation: 0,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                      ),
                      icon: Icon(copied ? Icons.check_rounded : Icons.copy_rounded, size: 17),
                      label: Text(
                        copied ? 'Copied!' : 'Copy CLI Command',
                        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          );
        },
      ),
    );
  }
}

class _RoundedSheetContainer extends StatelessWidget {
  final String title;
  final String subtitle;
  final Widget child;

  const _RoundedSheetContainer({
    required this.title,
    required this.subtitle,
    required this.child,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.vertical(top: Radius.circular(26)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 22),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Center(
                child: Container(
                  width: 38,
                  height: 4,
                  margin: const EdgeInsets.only(bottom: 14),
                  decoration: BoxDecoration(
                    color: const Color(0xFFE5E7EB),
                    borderRadius: BorderRadius.circular(99),
                  ),
                ),
              ),
              Text(
                title,
                style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: Color(0xFF111113)),
              ),
              const SizedBox(height: 3),
              Text(
                subtitle,
                style: const TextStyle(fontSize: 12.5, color: Color(0xFF6B7280)),
              ),
              const SizedBox(height: 8),
              child,
            ],
          ),
        ),
      ),
    );
  }
}

class _CircleActionBtn extends StatelessWidget {
  final IconData icon;
  final String? label;
  final Color color;
  final VoidCallback onTap;

  const _CircleActionBtn({
    required this.icon,
    this.label,
    required this.color,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 58,
            height: 58,
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.11),
              shape: BoxShape.circle,
              border: Border.all(color: color.withValues(alpha: 0.22), width: 1.2),
            ),
            child: Icon(icon, size: 26, color: color),
          ),
          if (label != null && label!.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(
              label!,
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                color: Color(0xFF111113),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _FloatingPillFooter extends StatefulWidget {
  final int selectedIndex;
  final ValueChanged<int> onSelect;
  final VoidCallback onMoreTap;

  const _FloatingPillFooter({
    required this.selectedIndex,
    required this.onSelect,
    required this.onMoreTap,
  });

  @override
  State<_FloatingPillFooter> createState() => _FloatingPillFooterState();
}

class _FloatingPillFooterState extends State<_FloatingPillFooter> {
  final _scrollCtrl = ScrollController();
  int _pinnedSlot = 0; // Visual slot (0, 1, or 2) where the selected pill stays fixed

  static const _items = [
    (Icons.home_rounded, Icons.home_outlined, 'Overview'),
    (Icons.monitor_rounded, Icons.monitor_outlined, 'Screen'),
    (Icons.videocam_rounded, Icons.videocam_outlined, 'Camera'),
    (Icons.grid_view_rounded, Icons.grid_view_outlined, 'Files'),
    (Icons.terminal_rounded, Icons.terminal_outlined, 'Shell'),
    (Icons.insights_rounded, Icons.insights_outlined, 'Activity'),
    (Icons.phone_in_talk_rounded, Icons.phone_in_talk_outlined, 'Phone'),
    (Icons.donut_large_rounded, Icons.donut_large_outlined, 'Usage'),
    (Icons.hub_rounded, Icons.hub_outlined, 'MCP'),
    (Icons.settings_rounded, Icons.settings_outlined, 'Settings'),
  ];

  void _handleTap(int index, int visualSlot) {
    setState(() {
      _pinnedSlot = visualSlot.clamp(0, 2);
    });
    widget.onSelect(index);
  }

  @override
  void dispose() {
    _scrollCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    const skyBlue = Color(0xFF0EA5E9);
    const darkBlack = Color(0xFF111113);

    final sel = widget.selectedIndex.clamp(0, _items.length - 1);
    final activeItem = _items[sel];
    final beforeSel = <int>[for (var i = 0; i < sel; i++) i];
    final afterSel = <int>[for (var i = sel + 1; i < _items.length; i++) i];
    final leftCount = _pinnedSlot.clamp(0, math.min(2, beforeSel.length));

    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
        child: Row(
          children: [
            Expanded(
              child: Container(
                height: 58,
                padding: const EdgeInsets.all(5),
                decoration: BoxDecoration(
                  color: darkBlack,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withValues(alpha: 0.22),
                      blurRadius: 18,
                      offset: const Offset(0, 8),
                    ),
                  ],
                ),
                child: LayoutBuilder(
                  builder: (ctx, constraints) {
                    final totalW = constraints.maxWidth;
                    final slotW = (totalW / 4.0).clamp(48.0, 74.0);
                    final activeW = slotW;

                    Widget iconSlot(int idx, int visualSlot) {
                      return GestureDetector(
                        onTap: () => _handleTap(idx, visualSlot),
                        behavior: HitTestBehavior.opaque,
                        child: SizedBox(
                          width: slotW,
                          height: 48,
                          child: Center(
                            child: Icon(
                              _items[idx].$2,
                              size: 24,
                              color: Colors.white.withValues(alpha: 0.65),
                            ),
                          ),
                        ),
                      );
                    }

                    return Row(
                      children: [
                        // Scrollable left unselected icons (when selected pill is at slot 1 or 2)
                        if (leftCount > 0)
                          SizedBox(
                            width: leftCount * slotW,
                            child: ClipRRect(
                              borderRadius: BorderRadius.circular(999),
                              child: SingleChildScrollView(
                                scrollDirection: Axis.horizontal,
                                reverse: true,
                                physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
                                child: Row(
                                  children: [
                                    for (var k = 0; k < beforeSel.length; k++)
                                      iconSlot(beforeSel[k], k.clamp(0, 1)),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        // Fixed selected icon pill (no text, larger icon)
                        AnimatedContainer(
                          duration: const Duration(milliseconds: 220),
                          curve: Curves.easeOutCubic,
                          width: activeW,
                          height: 48,
                          decoration: BoxDecoration(
                            color: skyBlue,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Center(
                            child: Icon(activeItem.$1, size: 25, color: Colors.white),
                          ),
                        ),
                        // Scrollable right unselected icons
                        Expanded(
                          child: ClipRRect(
                            borderRadius: BorderRadius.circular(999),
                            child: SingleChildScrollView(
                              controller: _scrollCtrl,
                              scrollDirection: Axis.horizontal,
                              physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
                              child: Row(
                                children: [
                                  for (var k = 0; k < afterSel.length; k++)
                                    iconSlot(afterSel[k], (leftCount + 1 + k).clamp(0, 2).toInt()),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ],
                    );
                  },
                ),
              ),
            ),
            const SizedBox(width: 10),
            GestureDetector(
              onTap: widget.onMoreTap,
              child: Container(
                width: 58,
                height: 58,
                decoration: BoxDecoration(
                  color: skyBlue,
                  shape: BoxShape.circle,
                  boxShadow: [
                    BoxShadow(
                      color: skyBlue.withValues(alpha: 0.35),
                      blurRadius: 16,
                      offset: const Offset(0, 6),
                    ),
                  ],
                ),
                child: const Icon(
                  Icons.add_rounded,
                  size: 26,
                  color: Colors.white,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
