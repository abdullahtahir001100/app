import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';

class McpScreen extends StatefulWidget {
  final String? selectedDeviceId;
  final VoidCallback? onOpenNotifications;

  const McpScreen({
    super.key,
    required this.selectedDeviceId,
    this.onOpenNotifications,
  });

  @override
  State<McpScreen> createState() => McpScreenState();
}

class McpScreenState extends State<McpScreen> {
  bool _loading = true;
  String _range = 'Month'; // 'Month' | 'Week' | 'Year'
  int _selectedBar = 2;
  List<Map<String, dynamic>> _tokens = [];
  List<Map<String, dynamic>> _logs = [];

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  @override
  void didUpdateWidget(covariant McpScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) {
      _refresh();
    }
  }

  Future<void> _refresh() async {
    if (mounted) setState(() => _loading = true);
    try {
      final results = await Future.wait([
        ApiClient.listMcpTokens().catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listMcpLogs().catchError((_) => <Map<String, dynamic>>[]),
      ]);
      if (mounted) {
        setState(() {
          _tokens = results[0];
          _logs = results[1];
        });
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(msg), behavior: SnackBarBehavior.floating, duration: const Duration(seconds: 2)),
    );
  }

  String _buildMcpJson(String token) {
    final url = '${ServerConfig.defaultServerUrl}/api/mcp';
    final obj = {
      'mcpServers': {
        'zenvora': {
          'url': url,
          'headers': {'Authorization': 'Bearer $token'},
        },
      },
    };
    return const JsonEncoder.withIndent('  ').convert(obj);
  }

  /// Called by MainShell footer '+' button when on MCP page!
  void openCreateTokenModal() {
    final nameCtrl = TextEditingController();
    int? expiresDays = 30;
    bool busy = false;
    String? generatedToken;

    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModal) => SafeArea(
          child: Padding(
            padding: EdgeInsets.fromLTRB(20, 14, 20, MediaQuery.of(ctx).viewInsets.bottom + 22),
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
                const Text('Generate MCP Token', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                const SizedBox(height: 14),
                TextField(
                  controller: nameCtrl,
                  enabled: generatedToken == null,
                  decoration: const InputDecoration(
                    labelText: 'Token Name',
                    hintText: 'e.g. Claude Desktop, Cursor',
                    border: OutlineInputBorder(),
                    isDense: true,
                  ),
                ),
                const SizedBox(height: 12),
                const Text('Expiry', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: ZenvoraTheme.muted)),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  children: [
                    for (final opt in <(String, int?)>[
                      ('7 Days', 7),
                      ('30 Days', 30),
                      ('90 Days', 90),
                      ('Never', null),
                    ])
                      ChoiceChip(
                        label: Text(opt.$1, style: TextStyle(fontSize: 12, color: expiresDays == opt.$2 ? Colors.white : ZenvoraTheme.fg)),
                        selected: expiresDays == opt.$2,
                        selectedColor: const Color(0xFF0EA5E9),
                        backgroundColor: ZenvoraTheme.surface,
                        onSelected: generatedToken == null ? (_) => setModal(() => expiresDays = opt.$2) : null,
                      ),
                  ],
                ),
                const SizedBox(height: 14),
                if (generatedToken == null)
                  ElevatedButton(
                    onPressed: busy
                        ? null
                        : () async {
                            final name = nameCtrl.text.trim();
                            if (name.isEmpty) {
                              _toast('Enter a token name first.');
                              return;
                            }
                            setModal(() => busy = true);
                            try {
                              final res = await ApiClient.createMcpToken(name, expiresInDays: expiresDays);
                              final tok = (res['token'] ?? res['plainToken'] ?? '').toString();
                              setModal(() => generatedToken = tok.isNotEmpty ? tok : 'zv_mcp_created');
                              _refresh();
                            } catch (_) {
                              _toast('Failed to generate token.');
                            } finally {
                              setModal(() => busy = false);
                            }
                          },
                    style: ElevatedButton.styleFrom(
                      backgroundColor: const Color(0xFF0EA5E9),
                      foregroundColor: Colors.white,
                      minimumSize: const Size.fromHeight(46),
                    ),
                    child: Text(busy ? 'Generating...' : 'Generate Token'),
                  )
                else ...[
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: ZenvoraTheme.bg,
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: ZenvoraTheme.border),
                    ),
                    child: SelectableText(
                      generatedToken!,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12, color: ZenvoraTheme.fg),
                    ),
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () {
                            Clipboard.setData(ClipboardData(text: _buildMcpJson(generatedToken!)));
                            _toast('MCP JSON config copied!');
                          },
                          icon: const Icon(Icons.data_object_rounded, size: 17),
                          label: const Text('Copy JSON'),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: ElevatedButton.icon(
                          onPressed: () {
                            Clipboard.setData(ClipboardData(text: generatedToken!));
                            _toast('Token copied!');
                          },
                          style: ElevatedButton.styleFrom(backgroundColor: const Color(0xFF0EA5E9), foregroundColor: Colors.white),
                          icon: const Icon(Icons.copy_rounded, size: 17),
                          label: const Text('Copy'),
                        ),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _deleteToken(String id) async {
    try {
      await ApiClient.deleteMcpToken(id);
      _toast('Token revoked.');
      _refresh();
    } catch (_) {
      _toast('Could not revoke token.');
    }
  }

  List<Map<String, dynamic>> _filteredLogs() {
    final selId = (widget.selectedDeviceId ?? '').trim();
    final now = DateTime.now();
    final maxDays = _range == 'Week' ? 7 : (_range == 'Year' ? 365 : 30);
    return _logs.where((l) {
      if (selId.isNotEmpty) {
        final direct = (l['deviceId'] ?? '').toString().trim();
        final args = l['args'] is Map ? l['args'] as Map : (l['params'] is Map ? l['params'] as Map : null);
        final nested = (args?['deviceId'] ?? '').toString().trim();
        final dev = direct.isNotEmpty ? direct : nested;
        if (dev != selId) return false;
      }
      final dt = DateTime.tryParse((l['createdAt'] ?? l['timestamp'] ?? '').toString());
      if (dt != null && now.difference(dt).inDays > maxDays) return false;
      return true;
    }).toList();
  }

  @override
  Widget build(BuildContext context) {
    final filteredLogs = _filteredLogs();
    final totalCalls = filteredLogs.length;
    final okCalls = filteredLogs.where((l) => l['success'] != false && l['status'] != 'error').length;
    final failRate = totalCalls > 0 ? (((totalCalls - okCalls) / totalCalls) * 100) : 0.0;

    // Aggregate tool counts for Top Tools section
    final toolCounts = <String, int>{};
    for (final l in filteredLogs) {
      final t = (l['tool'] ?? l['toolName'] ?? l['method'] ?? 'mcp_tool').toString();
      toolCounts[t] = (toolCounts[t] ?? 0) + 1;
    }
    final topTools = toolCounts.entries.toList()..sort((a, b) => b.value.compareTo(a.value));
    final maxTool = topTools.isNotEmpty ? topTools.first.value : 1;

    // Mon..Sat utilization bars
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    final dayCounts = List<int>.filled(6, 0);
    for (final l in filteredLogs) {
      final dt = DateTime.tryParse((l['createdAt'] ?? l['timestamp'] ?? '').toString());
      final idx = dt != null ? ((dt.weekday - 1) % 6) : 0;
      dayCounts[idx]++;
    }
    final maxDay = dayCounts.fold<int>(1, (m, v) => v > m ? v : m);
    final avgPct = totalCalls > 0
        ? ((dayCounts.reduce((a, b) => a + b) / (6.0 * maxDay)) * 100).round().clamp(1, 100)
        : 0;

    return Container(
      color: ZenvoraTheme.bg,
      child: SafeArea(
        bottom: false,
        child: RefreshIndicator(
          color: const Color(0xFF0EA5E9),
          onRefresh: _refresh,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(18, 12, 18, 112),
            children: [
              // Header
              Row(
                children: [
                  const Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'MCP Insights',
                          style: TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: -0.4, color: ZenvoraTheme.fg),
                        ),
                        SizedBox(height: 2),
                        Text('Model Context Protocol', style: TextStyle(fontSize: 12.5, color: ZenvoraTheme.muted)),
                      ],
                    ),
                  ),
                  NotificationBell(
                    selectedDeviceId: widget.selectedDeviceId,
                    onPressed: widget.onOpenNotifications,
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // Month / Week / Year Segmented Pill Bar
              Container(
                padding: const EdgeInsets.all(4),
                decoration: BoxDecoration(
                  color: const Color(0xFFE9EEF3),
                  borderRadius: BorderRadius.circular(24),
                ),
                child: Row(
                  children: [
                    for (final tab in ['Month', 'Week', 'Year'])
                      Expanded(
                        child: GestureDetector(
                          onTap: () => setState(() => _range = tab),
                          child: Container(
                            padding: const EdgeInsets.symmetric(vertical: 8),
                            decoration: BoxDecoration(
                              color: _range == tab ? Colors.white : Colors.transparent,
                              borderRadius: BorderRadius.circular(20),
                            ),
                            child: Text(
                              tab,
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: _range == tab ? FontWeight.w700 : FontWeight.w500,
                                color: _range == tab ? ZenvoraTheme.fg : ZenvoraTheme.muted,
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 20),

              // Borderless 2-Column Top KPIs
              Row(
                children: [
                  Expanded(
                    child: _kpiStat(
                      label: 'Active Tokens',
                      value: '${_tokens.length}',
                      trend: '▲ Ready for AI',
                      trendColor: const Color(0xFF0EA5E9),
                    ),
                  ),
                  Container(width: 1, height: 54, color: ZenvoraTheme.border.withValues(alpha: 0.5)),
                  const SizedBox(width: 16),
                  Expanded(
                    child: _kpiStat(
                      label: 'Error Rate',
                      value: '${failRate.toStringAsFixed(1)}%',
                      trend: '$totalCalls calls ($_range)',
                      trendColor: failRate > 10 ? ZenvoraTheme.rose : ZenvoraTheme.emerald,
                    ),
                  ),
                ],
              ),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 18),
                child: Divider(height: 1, color: ZenvoraTheme.border.withValues(alpha: 0.45)),
              ),

              // Borderless Tool Utilization Bar Chart
              Row(
                children: [
                  const Text('Tool utilization', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                  const Spacer(),
                  Text('avg $avgPct%', style: const TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
                ],
              ),
              const SizedBox(height: 16),
              SizedBox(
                height: 118,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: List.generate(6, (i) {
                    final pct = totalCalls > 0 ? ((dayCounts[i] / maxDay) * 100).round().clamp(0, 100) : 0;
                    final barH = pct > 0 ? (pct / 100.0 * 74).clamp(14.0, 74.0) : 8.0;
                    final sel = _selectedBar == i;
                    return GestureDetector(
                      onTap: () => setState(() => _selectedBar = i),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.end,
                        children: [
                          Text(
                            '$pct%',
                            style: TextStyle(
                              fontSize: 10.5,
                              fontWeight: sel ? FontWeight.w700 : FontWeight.w500,
                              color: sel ? const Color(0xFF0284C7) : ZenvoraTheme.muted,
                            ),
                          ),
                          const SizedBox(height: 6),
                          AnimatedContainer(
                            duration: const Duration(milliseconds: 180),
                            width: 34,
                            height: barH,
                            decoration: BoxDecoration(
                              color: pct == 0
                                  ? const Color(0xFFE2E8F0)
                                  : (sel ? const Color(0xFF0EA5E9) : const Color(0xFFBAE6FD)),
                              borderRadius: BorderRadius.circular(10),
                            ),
                          ),
                          const SizedBox(height: 6),
                          Text(days[i], style: const TextStyle(fontSize: 11, color: ZenvoraTheme.muted)),
                        ],
                      ),
                    );
                  }),
                ),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 18),
                child: Divider(height: 1, color: ZenvoraTheme.border.withValues(alpha: 0.45)),
              ),

              // Borderless Top MCP Tools
              Row(
                children: [
                  const Text('Top MCP tools', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                  const Spacer(),
                  Text('$totalCalls calls', style: const TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
                ],
              ),
              const SizedBox(height: 12),
              if (_loading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 16),
                  child: Center(child: CircularProgressIndicator(color: Color(0xFF0EA5E9), strokeWidth: 2.2)),
                )
              else if (topTools.isEmpty)
                const Text('No MCP tool calls for this device yet.', style: TextStyle(fontSize: 12.5, color: ZenvoraTheme.muted))
              else
                for (final entry in topTools.take(5)) ...[
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          entry.key,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: ZenvoraTheme.fg),
                        ),
                      ),
                      Text('${entry.value}', style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                    ],
                  ),
                  const SizedBox(height: 5),
                  ClipRRect(
                    borderRadius: BorderRadius.circular(99),
                    child: LinearProgressIndicator(
                      value: (entry.value / maxTool).clamp(0.08, 1.0),
                      minHeight: 4.5,
                      backgroundColor: const Color(0xFFE9EEF3),
                      color: const Color(0xFF0EA5E9),
                    ),
                  ),
                  const SizedBox(height: 11),
                ],
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 18),
                child: Divider(height: 1, color: ZenvoraTheme.border.withValues(alpha: 0.45)),
              ),

              // Borderless Access Tokens List
              Row(
                children: [
                  const Text('Access tokens', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                  const Spacer(),
                  Text('Tap + below to add', style: TextStyle(fontSize: 11.5, color: ZenvoraTheme.muted.withValues(alpha: 0.9))),
                ],
              ),
              const SizedBox(height: 10),
              if (_tokens.isEmpty)
                const Text('No tokens created yet.', style: TextStyle(fontSize: 12.5, color: ZenvoraTheme.muted))
              else
                for (var i = 0; i < _tokens.length; i++) ...[
                  Row(
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text((_tokens[i]['name'] ?? 'MCP Token').toString(),
                                style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg)),
                            Text((_tokens[i]['prefix'] ?? _tokens[i]['tokenPrefix'] ?? 'zv_mcp_***').toString(),
                                style: const TextStyle(fontFamily: 'monospace', fontSize: 11, color: ZenvoraTheme.muted)),
                          ],
                        ),
                      ),
                      IconButton(
                        icon: const Icon(Icons.delete_outline_rounded, size: 19, color: ZenvoraTheme.rose),
                        onPressed: () => _deleteToken((_tokens[i]['id'] ?? _tokens[i]['_id'] ?? '').toString()),
                      ),
                    ],
                  ),
                  if (i < _tokens.length - 1) Divider(height: 10, color: ZenvoraTheme.border.withValues(alpha: 0.35)),
                ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _kpiStat({
    required String label,
    required String value,
    required String trend,
    required Color trendColor,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: const TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
        const SizedBox(height: 4),
        Text(value, style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w800, color: ZenvoraTheme.fg)),
        const SizedBox(height: 3),
        Text(trend, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: trendColor)),
      ],
    );
  }
}
