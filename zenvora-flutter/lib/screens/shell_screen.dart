import 'dart:async';
import 'package:flutter/material.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/offline_status.dart';

class ShellScreen extends StatefulWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final ValueChanged<String> onSelectDevice;

  const ShellScreen({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
    required this.onSelectDevice,
  });

  @override
  State<ShellScreen> createState() => _ShellScreenState();
}

class _ShellScreenState extends State<ShellScreen> {
  final _cmdCtrl = TextEditingController();
  final _scrollCtrl = ScrollController();
  final _focusNode = FocusNode();
  final List<_TermLine> _lines = [
    const _TermLine('Welcome to Zenvora Shell', _TermKind.banner),
  ];
  final List<String> _history = [];
  int _historyIdx = -1;
  StreamSubscription<Map<String, dynamic>>? _sub;

  String _shellMode = 'auto'; // 'auto', 'cmd', 'powershell'
  String? _cwd;
  String? _username;
  bool _running = false;
  Timer? _cmdTimeout;

  @override
  void initState() {
    super.initState();
    _sub = ZenvoraWsClient.instance.events.listen(_handleEvent);
  }

  @override
  void didUpdateWidget(covariant ShellScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) {
      _cmdTimeout?.cancel();
      setState(() {
        _cwd = null;
        _username = null;
        _running = false;
        final name = _selectedDeviceName();
        if (name != null) {
          _lines.add(_TermLine('Switched to $name', _TermKind.banner));
        }
      });
      _scrollToBottom();
    }
  }

  String? _selectedDeviceName() {
    final id = widget.selectedDeviceId;
    if (id == null) return null;
    for (final d in widget.devices) {
      if ((d['deviceId'] ?? d['id'] ?? '').toString() == id) {
        return (d['deviceName'] ?? d['name'] ?? id).toString();
      }
    }
    return id;
  }

  void _handleEvent(Map<String, dynamic> ev) {
    final type = (ev['type'] ?? '').toString();
    if (type != 'shell_output' &&
        type != 'shell_output_chunk' &&
        type != 'shell_result' &&
        type != 'command_result' &&
        type != 'sys_error') {
      return;
    }

    final evDev = (ev['deviceId'] ?? ev['targetDeviceId'] ?? '').toString();
    if (evDev.isNotEmpty &&
        widget.selectedDeviceId != null &&
        evDev != widget.selectedDeviceId) {
      return;
    }

    final shellMap = ev['shell'] is Map
        ? Map<String, dynamic>.from(ev['shell'] as Map)
        : null;

    final out = (shellMap?['stdout'] ??
            ev['stdout'] ??
            ev['output'] ??
            ev['chunk'] ??
            ev['result'] ??
            '')
        .toString();
    final err = (shellMap?['stderr'] ??
            ev['stderr'] ??
            ev['error'] ??
            (type == 'sys_error' ? (ev['message'] ?? '') : ''))
        .toString();

    final cwd = (shellMap?['cwd'] ?? ev['cwd'] ?? '').toString();
    final user = (shellMap?['username'] ?? ev['username'] ?? '').toString();
    final timedOut = shellMap?['timed_out'] == true;
    final exitCode = shellMap?['exit_code'];

    if (!mounted) return;
    _cmdTimeout?.cancel();
    setState(() {
      _running = false;
      if (cwd.isNotEmpty) _cwd = cwd;
      if (user.isNotEmpty) _username = user;
      if (out.isNotEmpty) {
        _lines.add(_TermLine(out.trimRight(), _TermKind.stdout));
      }
      if (err.isNotEmpty) {
        _lines.add(_TermLine(err.trimRight(), _TermKind.stderr));
      }
      if (timedOut) {
        _lines.add(const _TermLine('[command timed out]', _TermKind.stderr));
      } else if (out.isEmpty &&
          err.isEmpty &&
          exitCode is int &&
          exitCode != 0) {
        _lines.add(_TermLine('[exit code $exitCode]', _TermKind.stderr));
      }
    });
    _scrollToBottom();
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scrollCtrl.hasClients) {
        _scrollCtrl.animateTo(
          _scrollCtrl.position.maxScrollExtent,
          duration: const Duration(milliseconds: 140),
          curve: Curves.easeOut,
        );
      }
    });
  }

  @override
  void dispose() {
    _cmdTimeout?.cancel();
    _sub?.cancel();
    _cmdCtrl.dispose();
    _scrollCtrl.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  String _promptLabel() {
    if (_cwd != null && _cwd!.isNotEmpty) {
      final normalized = _cwd!.replaceAll('\\', '/');
      final parts = normalized.split('/').where((p) => p.isNotEmpty).toList();
      final tail = parts.isEmpty ? '~' : parts.last;
      if (_username != null && _username!.isNotEmpty) {
        return '$_username:$tail \$ ';
      }
      return '$tail \$ ';
    }
    return '~ \$ ';
  }

  void _run() {
    final cmd = _cmdCtrl.text.trim();
    if (cmd.isEmpty) {
      _focusNode.requestFocus();
      return;
    }
    _history.remove(cmd);
    _history.add(cmd);
    if (_history.length > 50) _history.removeAt(0);
    _historyIdx = -1;

    if (cmd == 'clear' || cmd == 'cls') {
      setState(() => _lines.clear());
      _cmdCtrl.clear();
      _focusNode.requestFocus();
      return;
    }

    final prompt = _promptLabel();
    final id = widget.selectedDeviceId;
    setState(() => _lines.add(_TermLine('$prompt$cmd', _TermKind.cmd)));

    if (id != null && id.isNotEmpty) {
      if (!isDeviceOnline(widget.devices, id)) {
        setState(() => _lines.add(const _TermLine('Device is offline.', _TermKind.stderr)));
        showZenvoraOfflinePopup(
          context,
          title: 'Device Offline',
          message: 'Connect the device to run shell commands.',
          icon: Icons.terminal_rounded,
        );
      } else {
        setState(() => _running = true);
        _cmdTimeout?.cancel();
        _cmdTimeout = Timer(const Duration(seconds: 30), () {
          if (mounted && _running) {
            setState(() {
              _running = false;
              _lines.add(const _TermLine('[no response from agent]', _TermKind.stderr));
            });
            _scrollToBottom();
          }
        });
        final payload = <String, dynamic>{
          'command': cmd,
          'shellId': 'mobile-shell',
        };
        if (_shellMode != 'auto') {
          payload['shell'] = _shellMode;
        }
        ZenvoraWsClient.instance.dispatch(id, 'SHELL_EXECUTE', payload);
      }
    } else {
      setState(() => _lines.add(const _TermLine('No target device selected.', _TermKind.stderr)));
    }
    _cmdCtrl.clear();
    _focusNode.requestFocus();
    _scrollToBottom();
  }

  void _recallHistory(int delta) {
    if (_history.isEmpty) return;
    setState(() {
      if (_historyIdx == -1) {
        _historyIdx = delta < 0 ? _history.length - 1 : 0;
      } else {
        _historyIdx = (_historyIdx + delta).clamp(0, _history.length - 1);
      }
      _cmdCtrl.text = _history[_historyIdx];
      _cmdCtrl.selection = TextSelection.collapsed(offset: _cmdCtrl.text.length);
    });
    _focusNode.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    final prompt = _promptLabel();
    return GestureDetector(
      onTap: () => _focusNode.requestFocus(),
      child: Container(
        color: ZenvoraTheme.bg,
        width: double.infinity,
        height: double.infinity,
        child: SafeArea(
          bottom: false,
          child: Stack(
            children: [
              Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 6, 56, 0),
                    child: ZenvoraOfflineBanner(
                      devices: widget.devices,
                      selectedDeviceId: widget.selectedDeviceId,
                    ),
                  ),
                  Expanded(
                    child: ListView.builder(
                      controller: _scrollCtrl,
                      padding: EdgeInsets.fromLTRB(
                        16,
                        14,
                        16,
                        MediaQuery.of(context).viewInsets.bottom + 96,
                      ),
                      itemCount: _lines.length + 1,
                      itemBuilder: (_, i) {
                        if (i < _lines.length) {
                          final l = _lines[i];
                          final Color col = switch (l.kind) {
                            _TermKind.banner => const Color(0xFF0EA5E9),
                            _TermKind.cmd => const Color(0xFF059669),
                            _TermKind.stderr => const Color(0xFFDC2626),
                            _TermKind.stdout => ZenvoraTheme.fg,
                          };
                          return Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: SelectableText(
                              l.text,
                              style: TextStyle(
                                color: col,
                                fontFamily: 'monospace',
                                fontSize: 13,
                                height: 1.42,
                              ),
                            ),
                          );
                        }

                        // Inline prompt right inside the light app-themed terminal canvas
                        return Row(
                          crossAxisAlignment: CrossAxisAlignment.center,
                          children: [
                            Text(
                              prompt,
                              style: const TextStyle(
                                fontFamily: 'monospace',
                                fontSize: 13.5,
                                fontWeight: FontWeight.w700,
                                color: Color(0xFF059669),
                              ),
                            ),
                            if (_running) ...[
                              const SizedBox(
                                width: 12,
                                height: 12,
                                child: CircularProgressIndicator(
                                  strokeWidth: 1.8,
                                  color: Color(0xFF0EA5E9),
                                ),
                              ),
                              const SizedBox(width: 8),
                            ],
                            Expanded(
                              child: TextField(
                                controller: _cmdCtrl,
                                focusNode: _focusNode,
                                autofocus: true,
                                autocorrect: false,
                                enableSuggestions: false,
                                textInputAction: TextInputAction.send,
                                style: const TextStyle(
                                  fontFamily: 'monospace',
                                  fontSize: 13.5,
                                  color: ZenvoraTheme.fg,
                                ),
                                cursorColor: const Color(0xFF0EA5E9),
                                decoration: const InputDecoration(
                                  isDense: true,
                                  filled: false,
                                  border: InputBorder.none,
                                  enabledBorder: InputBorder.none,
                                  focusedBorder: InputBorder.none,
                                  contentPadding: EdgeInsets.symmetric(vertical: 4),
                                ),
                                onSubmitted: (_) => _run(),
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                ],
              ),

              // Same classic 3-dot circular menu as Camera & Screen Monitor
              Positioned(
                top: 10,
                right: 12,
                child: Container(
                  width: 34,
                  height: 34,
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.55),
                    shape: BoxShape.circle,
                  ),
                  child: PopupMenuButton<String>(
                    color: const Color(0xFF111113).withValues(alpha: 0.84),
                    elevation: 4,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                    padding: EdgeInsets.zero,
                    icon: const Icon(
                      Icons.more_vert_rounded,
                      size: 18,
                      color: Colors.white,
                    ),
                    onSelected: (val) {
                      switch (val) {
                        case 'clear':
                          setState(() => _lines.clear());
                          _focusNode.requestFocus();
                        case 'prev_cmd':
                          _recallHistory(-1);
                        case 'mode_auto':
                          setState(() {
                            _shellMode = 'auto';
                            _lines.add(const _TermLine('[shell: auto]', _TermKind.banner));
                          });
                      }
                    },
                    itemBuilder: (_) => [
                      const PopupMenuItem(
                        height: 40,
                        value: 'clear',
                        child: Row(
                          children: [
                            Icon(Icons.delete_sweep_rounded, size: 16, color: Colors.white),
                            SizedBox(width: 8),
                            Text('Clear', style: TextStyle(color: Colors.white, fontSize: 13)),
                          ],
                        ),
                      ),
                      const PopupMenuItem(
                        height: 40,
                        value: 'prev_cmd',
                        child: Row(
                          children: [
                            Icon(Icons.history_rounded, size: 16, color: Colors.white),
                            SizedBox(width: 8),
                            Text('Last Command', style: TextStyle(color: Colors.white, fontSize: 13)),
                          ],
                        ),
                      ),
                      PopupMenuItem(
                        height: 40,
                        value: 'mode_auto',
                        child: Row(
                          children: [
                            Icon(
                              _shellMode == 'auto' ? Icons.check_circle_rounded : Icons.terminal_rounded,
                              size: 16,
                              color: _shellMode == 'auto' ? const Color(0xFF0EA5E9) : Colors.white,
                            ),
                            const SizedBox(width: 8),
                            const Text('Auto Shell', style: TextStyle(color: Colors.white, fontSize: 13)),
                          ],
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
}

enum _TermKind { banner, cmd, stdout, stderr }

class _TermLine {
  final String text;
  final _TermKind kind;
  const _TermLine(this.text, this.kind);
}
