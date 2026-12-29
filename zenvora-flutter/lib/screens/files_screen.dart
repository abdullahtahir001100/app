import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:video_player/video_player.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';
import '../widgets/offline_status.dart';

class FilesScreen extends StatefulWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final ValueChanged<String> onSelectDevice;
  final VoidCallback? onOpenLogs;

  const FilesScreen({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
    required this.onSelectDevice,
    this.onOpenLogs,
  });

  @override
  State<FilesScreen> createState() => _FilesScreenState();
}

class _FilesScreenState extends State<FilesScreen> {
  final _searchCtrl = TextEditingController();
  bool _inFolder = false;
  bool _showSearch = false;
  String _currentPath = '';
  String _homePath = '';
  final List<String> _navHistory = [];
  String _searchQuery = '';
  String _sortMode = 'folders'; // 'folders' | 'name' | 'size'
  bool _gridView = false;
  bool _loading = false;
  String? _error;
  List<Map<String, dynamic>> _items = [];
  List<Map<String, dynamic>> _roots = [];
  Map<String, String> _user = {};
  static final Map<String, List<Map<String, dynamic>>> _dirCache = {};
  static final Map<String, Uint8List> _thumbCache = {};
  final Set<String> _thumbLoading = {};
  int _recentPage = 0;

  @override
  void initState() {
    super.initState();
    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    if (widget.selectedDeviceId != null) _loadRoots();
  }

  @override
  void didUpdateWidget(covariant FilesScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId && widget.selectedDeviceId != null) {
      _inFolder = false;
      _loadRoots();
    }
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadRoots() async {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    if (!isDeviceOnline(widget.devices, id)) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = 'Device is offline. Connect the device to load files.';
        });
      }
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final res = await ApiClient.execFile(id, 'FILE_GET_ROOTS', '');
      final fr = (res['file_result'] as Map?) ?? res;
      if (fr['error'] != null) {
        if (mounted) setState(() => _error = fr['error'].toString());
      } else {
        final home = (fr['home'] ?? '').toString();
        final rawRoots = fr['roots'] ?? fr['drives'];
        if (mounted) {
          setState(() {
            _homePath = home;
            if (rawRoots is List) {
              _roots = rawRoots.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
            }
          });
        }
      }
    } catch (e) {
      if (mounted) setState(() => _error = ServerConfig.formatError(e, 'Failed to load files.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _openFolderPath(String path, {bool forceRefresh = false, bool fromBack = false}) async {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Connect the device to use the file manager.',
        icon: Icons.folder_off_rounded,
      );
      return;
    }
    final cacheKey = '$id::$path';
    final cached = !forceRefresh ? _dirCache[cacheKey] : null;
    setState(() {
      if (!_inFolder) {
        _navHistory
          ..clear()
          ..add(path);
      } else if (!fromBack && (_navHistory.isEmpty || _navHistory.last != path)) {
        _navHistory.add(path);
      }
      _inFolder = true;
      _currentPath = path;
      if (cached != null) {
        _items = cached;
        _loading = false;
      } else {
        _loading = true;
      }
      _error = null;
    });
    try {
      final res = await ApiClient.execFile(id, 'FILE_LIST_DIR', path);
      final fr = (res['file_result'] as Map?) ?? res;
      if (fr['error'] != null) {
        if (mounted && cached == null) setState(() => _error = fr['error'].toString());
      } else if (res['success'] == false) {
        if (mounted && cached == null) setState(() => _error = (res['message'] ?? 'Failed to list files').toString());
      } else {
        final raw = fr['items'] ?? fr['entries'] ?? fr['files'];
        final actualPath = (fr['path'] ?? path).toString();
        if (mounted && raw is List) {
          final parsed = raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
          _dirCache[cacheKey] = parsed;
          if (actualPath.isNotEmpty) _dirCache['$id::$actualPath'] = parsed;
          setState(() {
            if (actualPath.isNotEmpty) _currentPath = actualPath;
            _items = parsed;
          });
        }
      }
    } catch (e) {
      if (mounted && cached == null) setState(() => _error = ServerConfig.formatError(e, 'Failed to load files.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _goBack() {
    if (!_inFolder) return;
    if (_navHistory.length > 1) {
      _navHistory.removeLast();
      _openFolderPath(_navHistory.last, fromBack: true);
      return;
    }
    _navHistory.clear();
    setState(() {
      _inFolder = false;
      _showSearch = false;
      _searchQuery = '';
      _searchCtrl.clear();
    });
  }

  bool _isDir(Map<String, dynamic> it) {
    final kind = (it['kind'] ?? it['type'] ?? '').toString().toLowerCase();
    return it['is_dir'] == true || kind == 'folder' || kind == 'dir' || kind == 'directory';
  }

  bool _isImage(String name) {
    final l = name.toLowerCase();
    return l.endsWith('.png') || l.endsWith('.jpg') || l.endsWith('.jpeg') || l.endsWith('.webp') || l.endsWith('.gif') || l.endsWith('.bmp');
  }

  bool _isVideo(String name) {
    final l = name.toLowerCase();
    return l.endsWith('.mp4') || l.endsWith('.mov') || l.endsWith('.mkv') || l.endsWith('.webm') || l.endsWith('.avi') || l.endsWith('.3gp');
  }

  bool _isTextPreviewable(String name) {
    final l = name.toLowerCase();
    return l.endsWith('.txt') ||
        l.endsWith('.json') ||
        l.endsWith('.md') ||
        l.endsWith('.csv') ||
        l.endsWith('.log') ||
        l.endsWith('.yaml') ||
        l.endsWith('.yml') ||
        l.endsWith('.xml') ||
        l.endsWith('.html') ||
        l.endsWith('.css') ||
        l.endsWith('.js') ||
        l.endsWith('.ts') ||
        l.endsWith('.dart') ||
        l.endsWith('.rs') ||
        l.endsWith('.py') ||
        l.endsWith('.sh') ||
        l.endsWith('.env');
  }

  bool _isPreviewable(String name) => _isImage(name) || _isVideo(name) || _isTextPreviewable(name);

  Future<Uint8List?> _downloadBytes(String path, String name) async {
    final id = widget.selectedDeviceId;
    if (id == null) return null;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(context, title: 'Device Offline', message: 'Device is offline.');
      return null;
    }
    final res = await ApiClient.execFile(id, 'FILE_DOWNLOAD', path);
    final fr = (res['file_result'] as Map?) ?? res;
    if (fr['error'] != null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(fr['error'].toString())));
      }
      return null;
    }
    final b64 = (fr['content_b64'] ?? '').toString();
    if (b64.isEmpty) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('File too large or empty for inline transfer')));
      }
      return null;
    }
    return base64Decode(b64);
  }

  Future<File?> _downloadToFile(
    String path,
    String name,
    Directory targetDir, {
    int? expectedSize,
  }) async {
    final id = widget.selectedDeviceId;
    if (id == null) return null;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(context, title: 'Device Offline', message: 'Device is offline.');
      return null;
    }

    if (!await targetDir.exists()) {
      await targetDir.create(recursive: true);
    }
    final safeName = name.replaceAll(RegExp(r'[/\\]'), '_');
    final outFile = File('${targetDir.path}/$safeName');

    final progressNotifier = ValueNotifier<String>('Starting download...');
    var cancelled = false;

    if (mounted) {
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (ctx) => AlertDialog(
          title: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
          content: ValueListenableBuilder<String>(
            valueListenable: progressNotifier,
            builder: (_, msg, __) => Row(
              children: [
                const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.4)),
                const SizedBox(width: 14),
                Expanded(child: Text(msg, style: const TextStyle(fontSize: 13))),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () {
                cancelled = true;
                Navigator.pop(ctx);
              },
              child: const Text('Cancel'),
            ),
          ],
        ),
      );
    }

    IOSink? sink;
    try {
      sink = outFile.openWrite();
      int offset = 0;
      const int chunkLen = 512 * 1024; // 512 KB chunks (reliable over internet up to 10 GB+)
      int total = expectedSize ?? 0;

      while (!cancelled) {
        final res = await ApiClient.execFile(
          id,
          'FILE_DOWNLOAD',
          path,
          extra: {'offset': offset, 'length': chunkLen},
        );
        final fr = (res['file_result'] as Map?) ?? res;
        if (fr['error'] != null) {
          throw Exception(fr['error'].toString());
        }
        if (fr['size'] is num) {
          total = (fr['size'] as num).toInt();
        }
        final b64 = (fr['content_b64'] ?? '').toString();
        if (b64.isNotEmpty) {
          final bytes = base64Decode(b64);
          sink.add(bytes);
          offset += bytes.length;
        }
        final eof = fr['eof'] == true || offset >= total || b64.isEmpty;
        if (total > 0) {
          final pct = ((offset * 100) / total).clamp(0, 100).toStringAsFixed(0);
          progressNotifier.value = '$pct% (${_fmtSize(offset)} / ${_fmtSize(total)})';
        } else {
          progressNotifier.value = _fmtSize(offset);
        }
        if (eof) break;
      }

      await sink.flush();
      await sink.close();
      sink = null;

      if (mounted && !cancelled) {
        Navigator.of(context, rootNavigator: false).maybePop();
      }
      if (cancelled) {
        try {
          if (await outFile.exists()) await outFile.delete();
        } catch (_) {}
        return null;
      }
      return outFile;
    } catch (e) {
      try {
        await sink?.close();
      } catch (_) {}
      if (mounted && !cancelled) {
        Navigator.of(context, rootNavigator: false).maybePop();
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ServerConfig.formatError(e, 'Download failed.'))),
        );
      }
      return null;
    } finally {
      progressNotifier.dispose();
    }
  }

  Future<Directory> _downloadDir() async {
    Directory dir = Directory('/storage/emulated/0/Download/Zenvora');
    if (!await dir.exists()) {
      try {
        await dir.create(recursive: true);
      } catch (_) {
        dir = Directory.systemTemp;
      }
    }
    return dir;
  }

  static const _filesChannel = MethodChannel('com.zenvora.app/files');
  final Queue<Map<String, dynamic>> _thumbQueue = Queue<Map<String, dynamic>>();
  int _activeThumbJobs = 0;

  Future<void> _downloadAndSaveFile(String path, String name, {int? size, bool openAfter = false}) async {
    final dir = await _downloadDir();
    final saved = await _downloadToFile(path, name, dir, expectedSize: size);
    if (saved != null && mounted) {
      if (openAfter && Platform.isAndroid) {
        final opened = await _filesChannel.invokeMethod<bool>('openFile', {
          'path': saved.path,
          'name': name,
        });
        if (opened == true) return;
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Saved: ${saved.path}'), duration: const Duration(seconds: 3)),
      );
    }
  }

  Future<void> _downloadFolder(String path, String name) async {
    final id = widget.selectedDeviceId;
    if (id == null) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(context, title: 'Device Offline', message: 'Device is offline.');
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Compressing $name...')));
    final zipName = '${name.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_')}.zip';
    final res = await ApiClient.execFile(id, 'FILE_COMPRESS', path, extra: {'zip_name': zipName});
    final fr = (res['file_result'] as Map?) ?? res;
    if (fr['error'] != null) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(fr['error'].toString())));
      return;
    }
    final zipPath = (fr['path'] ?? '').toString();
    if (zipPath.isEmpty) return;
    await _downloadAndSaveFile(zipPath, zipName);
  }

  Future<void> _openItem(Map<String, dynamic> item) async {
    final isDir = _isDir(item);
    final path = (item['path'] ?? '').toString();
    final name = (item['name'] ?? '').toString();
    final size = (item['size'] as num?)?.toInt();
    if (isDir) {
      await _openFolderPath(path);
      return;
    }
    if (_isImage(name)) {
      await _previewImage(path, name);
    } else if (_isVideo(name)) {
      await _previewVideo(path, name, size: size);
    } else if (_isTextPreviewable(name)) {
      await _previewText(path, name, size: size);
    } else {
      await _downloadAndSaveFile(path, name, size: size, openAfter: true);
    }
  }

  Future<void> _previewImage(String path, String name) async {
    final id = widget.selectedDeviceId ?? '';
    final cached = _thumbCache['$id::$path'];
    Uint8List? bytes = cached;
    if (bytes == null) {
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (_) => const Center(child: CircularProgressIndicator()),
      );
      bytes = await _downloadBytes(path, name);
      if (!mounted) return;
      Navigator.pop(context);
      if (bytes == null) return;
    }

    await Navigator.of(context, rootNavigator: true).push(
      MaterialPageRoute<void>(
        builder: (_) => _FullPageImageViewer(
          name: name,
          bytes: bytes!,
          onDownload: () => _downloadAndSaveFile(path, name),
        ),
      ),
    );
  }

  Future<void> _previewVideo(String path, String name, {int? size}) async {
    final id = widget.selectedDeviceId;
    if (id == null) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(context, title: 'Device Offline', message: 'Device is offline.');
      return;
    }

    // Stream directly inside _FullPageVideoViewer via local HTTP Range server (no download prompt!)
    await Navigator.of(context, rootNavigator: true).push(
      MaterialPageRoute<void>(
        builder: (_) => _FullPageVideoViewer(
          name: name,
          deviceId: id,
          remotePath: path,
          totalSize: size,
          onDownload: () => _downloadAndSaveFile(path, name, size: size),
        ),
      ),
    );
  }

  Future<void> _previewText(String path, String name, {int? size}) async {
    final id = widget.selectedDeviceId;
    if (id == null) return;
    final res = await ApiClient.execFile(id, 'FILE_READ_TEXT', path);
    final fr = (res['file_result'] as Map?) ?? res;
    final content = (fr['content'] ?? '').toString();
    final err = (fr['error'] ?? '').toString();
    if (!mounted) return;

    await Navigator.of(context, rootNavigator: true).push(
      MaterialPageRoute<void>(
        builder: (ctx) => Scaffold(
          backgroundColor: Colors.white,
          appBar: AppBar(
            backgroundColor: Colors.white,
            foregroundColor: const Color(0xFF111827),
            elevation: 0,
            title: Text(name, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
            actions: [
              PopupMenuButton<String>(
                icon: const Icon(Icons.more_vert_rounded),
                onSelected: (v) async {
                  if (v == 'download') {
                    await _downloadAndSaveFile(path, name, size: size);
                  }
                },
                itemBuilder: (_) => const [
                  PopupMenuItem(value: 'download', child: Text('Download')),
                ],
              ),
            ],
          ),
          body: SingleChildScrollView(
            padding: const EdgeInsets.all(16),
            child: SelectableText(
              err.isNotEmpty ? 'Cannot preview this file ($err).' : content,
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.45),
            ),
          ),
        ),
      ),
    );
  }

  List<Map<String, dynamic>> get _filteredItems {
    var list = _items.where((it) {
      if (_searchQuery.isEmpty) return true;
      return (it['name'] ?? '').toString().toLowerCase().contains(_searchQuery.toLowerCase());
    }).toList();

    list.sort((a, b) {
      final aDir = _isDir(a);
      final bDir = _isDir(b);
      if (aDir != bDir) return aDir ? -1 : 1;
      if (_sortMode == 'size') {
        final sa = (a['size'] as num?)?.toInt() ?? 0;
        final sb = (b['size'] as num?)?.toInt() ?? 0;
        return sb.compareTo(sa);
      }
      return (a['name'] ?? '').toString().toLowerCase().compareTo((b['name'] ?? '').toString().toLowerCase());
    });
    return list;
  }

  String _fmtSize(dynamic size) {
    final s = (size is num) ? size.toInt() : 0;
    if (s <= 0) return '—';
    if (s < 1024) return '$s B';
    if (s < 1024 * 1024) return '${(s / 1024).toStringAsFixed(1)} KB';
    if (s < 1024 * 1024 * 1024) return '${(s / (1024 * 1024)).toStringAsFixed(1)} MB';
    return '${(s / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB';
  }

  String get _folderTitle {
    if (_currentPath.isEmpty || _currentPath == _homePath) return 'Home';
    final clean = _currentPath.endsWith('/') && _currentPath.length > 1
        ? _currentPath.substring(0, _currentPath.length - 1)
        : _currentPath;
    final idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.substring(idx + 1) : clean;
  }

  int get _totalBytes => _items.fold<int>(0, (sum, it) => sum + ((it['size'] as num?)?.toInt() ?? 0));

  @override
  Widget build(BuildContext context) {
    if (_inFolder) {
      return _buildInsideFolderView();
    }
    return _buildMainExploreView();
  }

  File _thumbCacheFile(String devId, String path) {
    final hash = base64Url.encode(utf8.encode('$devId::$path')).replaceAll('=', '');
    final shortName = hash.length > 64 ? hash.substring(hash.length - 64) : hash;
    return File('${Directory.systemTemp.path}/zenvora_thumbs/$shortName.bin');
  }

  void _maybeLoadThumb(Map<String, dynamic> it) {
    final id = widget.selectedDeviceId ?? '';
    final name = (it['name'] ?? '').toString();
    final path = (it['path'] ?? '').toString();
    final isImg = _isImage(name);
    final isVid = _isVideo(name);
    if (id.isEmpty || path.isEmpty || (!isImg && !isVid)) return;
    final cacheKey = '$id::$path';
    if (_thumbCache.containsKey(cacheKey) || _thumbLoading.contains(cacheKey)) return;
    _thumbLoading.add(cacheKey);

    final diskFile = _thumbCacheFile(id, path);
    if (diskFile.existsSync()) {
      diskFile.readAsBytes().then((bytes) {
        if (bytes.isNotEmpty && mounted) {
          setState(() => _thumbCache[cacheKey] = bytes);
        }
      }).whenComplete(() => _thumbLoading.remove(cacheKey));
      return;
    }

    _thumbQueue.add({'id': id, 'name': name, 'path': path, 'isVid': isVid, 'key': cacheKey, 'diskFile': diskFile});
    _pumpThumbQueue();
  }

  void _pumpThumbQueue() {
    while (_activeThumbJobs < 4 && _thumbQueue.isNotEmpty) {
      final job = _thumbQueue.removeFirst();
      _activeThumbJobs++;
      final id = job['id'] as String;
      final name = job['name'] as String;
      final path = job['path'] as String;
      final isVid = job['isVid'] as bool;
      final cacheKey = job['key'] as String;
      final diskFile = job['diskFile'] as File;

      final action = isVid ? 'FILE_VIDEO_THUMB' : 'FILE_IMAGE_THUMB';
      ApiClient.execFile(id, action, path).then((res) {
        final fr = (res['file_result'] as Map?) ?? res;
        final b64 = (fr['content_b64'] ?? '').toString();
        return b64.isNotEmpty ? base64Decode(b64) : null;
      }).catchError((_) => null).then((bytes) async {
        if (bytes == null && !isVid) {
          bytes = await _downloadBytes(path, name);
        }
        if (bytes != null && bytes.isNotEmpty) {
          try {
            await diskFile.parent.create(recursive: true);
            await diskFile.writeAsBytes(bytes);
          } catch (_) {}
          if (mounted) {
            setState(() => _thumbCache[cacheKey] = bytes!);
          }
        }
      }).whenComplete(() {
        _thumbLoading.remove(cacheKey);
        _activeThumbJobs--;
        _pumpThumbQueue();
      });
    }
  }

  // Screen 1 (Left Image): Clean File & Explore View
  Widget _buildMainExploreView() {
    final userName = (_user['name'] ?? 'User').trim();
    final quickCards = _roots.isNotEmpty
        ? _roots.take(5).toList()
        : [
            {'label': 'Home', 'path': _homePath},
            {'label': 'Desktop', 'path': _homePath.isNotEmpty ? '$_homePath/Desktop' : ''},
            {'label': 'Documents', 'path': _homePath.isNotEmpty ? '$_homePath/Documents' : ''},
            {'label': 'Downloads', 'path': _homePath.isNotEmpty ? '$_homePath/Downloads' : ''},
          ];

    final exploreItems = [
      ('Photo', 'Pictures & Images', _homePath.isNotEmpty ? '$_homePath/Pictures' : ''),
      ('Video', 'Clips & Movies', _homePath.isNotEmpty ? '$_homePath/Videos' : ''),
      ('Audio', 'Music & Tracks', _homePath.isNotEmpty ? '$_homePath/Music' : ''),
      ('Docs', 'Documents & PDF', _homePath.isNotEmpty ? '$_homePath/Documents' : ''),
      ('Desktop', 'Quick Access', _homePath.isNotEmpty ? '$_homePath/Desktop' : ''),
      ('Downloads', 'Saved Files', _homePath.isNotEmpty ? '$_homePath/Downloads' : ''),
    ];

    return Container(
      color: const Color(0xFFFCFCFA),
      child: SafeArea(
        bottom: false,
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(0, 14, 0, 98),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 22),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        Text(
                          userName,
                          style: const TextStyle(
                            fontSize: 13,
                            fontFamily: 'monospace',
                            color: Color(0xFF9CA3AF),
                          ),
                        ),
                        const SizedBox(width: 10),
                        CircleAvatar(
                          radius: 18,
                          backgroundColor: const Color(0xFFFDE2E8),
                          child: Text(
                            userName.isNotEmpty ? userName[0].toUpperCase() : 'Z',
                            style: const TextStyle(fontWeight: FontWeight.w700, color: Color(0xFFBE185D)),
                          ),
                        ),
                        const SizedBox(width: 4),
                        NotificationBell(
                          selectedDeviceId: widget.selectedDeviceId,
                          onPressed: widget.onOpenLogs,
                        ),
                      ],
                    ),
                    const Text(
                      'File',
                      style: TextStyle(
                        fontSize: 26,
                        fontWeight: FontWeight.w800,
                        fontFamily: 'monospace',
                        color: Color(0xFF111827),
                      ),
                    ),
                    const SizedBox(height: 4),
                    const Text(
                      'Recent files',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontFamily: 'monospace',
                        color: Color(0xFF9CA3AF),
                      ),
                    ),
                    ZenvoraOfflineBanner(devices: widget.devices, selectedDeviceId: widget.selectedDeviceId),
                    const SizedBox(height: 20),
                  ],
                ),
              ),

              // Horizontal Folder Cards: Active card taller & warm amber, others shorter & muted sand
              SizedBox(
                height: 162,
                child: ListView.separated(
                  padding: const EdgeInsets.symmetric(horizontal: 22),
                  scrollDirection: Axis.horizontal,
                  itemCount: quickCards.length,
                  separatorBuilder: (_, __) => const SizedBox(width: 16),
                  itemBuilder: (_, i) {
                    final card = quickCards[i];
                    final label = (card['label'] ?? card['name'] ?? 'Folder').toString();
                    final path = (card['path'] ?? '').toString();
                    final isMain = i == _recentPage;
                    final cardH = isMain ? 148.0 : 120.0;
                    final cardW = isMain ? 196.0 : 164.0;
                    return GestureDetector(
                      onTap: () {
                        setState(() => _recentPage = i);
                        _openFolderPath(path);
                      },
                      child: Align(
                        alignment: Alignment.bottomCenter,
                        child: SizedBox(
                          width: cardW,
                          height: cardH,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Container(
                                width: isMain ? 74 : 58,
                                height: 13,
                                decoration: BoxDecoration(
                                  color: isMain ? const Color(0xFFF7CB7E) : const Color(0xFFD5CCB2),
                                  borderRadius: const BorderRadius.vertical(top: Radius.circular(8)),
                                ),
                              ),
                              Expanded(
                                child: Container(
                                  width: double.infinity,
                                  padding: const EdgeInsets.all(16),
                                  decoration: BoxDecoration(
                                    gradient: LinearGradient(
                                      colors: isMain
                                          ? const [Color(0xFFF8CC82), Color(0xFFF2BA69)]
                                          : const [Color(0xFFD7CEB5), Color(0xFFC5B99B)],
                                      begin: Alignment.topLeft,
                                      end: Alignment.bottomRight,
                                    ),
                                    borderRadius: const BorderRadius.only(
                                      topRight: Radius.circular(18),
                                      bottomLeft: Radius.circular(18),
                                      bottomRight: Radius.circular(18),
                                    ),
                                    boxShadow: [
                                      BoxShadow(
                                        color: (isMain ? const Color(0xFFF2BA69) : const Color(0xFFC5B99B))
                                            .withValues(alpha: 0.35),
                                        blurRadius: 18,
                                        offset: const Offset(0, 10),
                                      ),
                                    ],
                                  ),
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    mainAxisAlignment: MainAxisAlignment.end,
                                    children: [
                                      Text(
                                        'Open folder',
                                        style: TextStyle(
                                          fontSize: 11,
                                          fontFamily: 'monospace',
                                          color: Colors.white.withValues(alpha: 0.9),
                                        ),
                                      ),
                                      const SizedBox(height: 3),
                                      Text(
                                        label,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontSize: 16.5,
                                          fontWeight: FontWeight.w700,
                                          color: Colors.white,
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
                  },
                ),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: List.generate(quickCards.length.clamp(1, 5), (i) {
                  final active = i == _recentPage;
                  return Container(
                    margin: const EdgeInsets.symmetric(horizontal: 4),
                    width: 5,
                    height: 5,
                    decoration: BoxDecoration(
                      color: active ? const Color(0xFF9CA3AF) : const Color(0xFFE5E7EB),
                      shape: BoxShape.circle,
                    ),
                  );
                }),
              ),
              const SizedBox(height: 22),

              // Bottom White Explore Sheet
              Container(
                width: double.infinity,
                padding: const EdgeInsets.fromLTRB(22, 22, 22, 16),
                decoration: const BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        const Text(
                          'Explore',
                          style: TextStyle(
                            fontSize: 20,
                            fontWeight: FontWeight.w800,
                            fontFamily: 'monospace',
                            color: Color(0xFF111827),
                          ),
                        ),
                        GestureDetector(
                          onTap: _loadRoots,
                          child: const Row(
                            children: [
                              CircleAvatar(radius: 2, backgroundColor: Color(0xFF111827)),
                              SizedBox(width: 5),
                              CircleAvatar(radius: 2, backgroundColor: Color(0xFF111827)),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 18),

                    // 2-Column Soft Blush-Pink Folder Grid
                    GridView.builder(
                      shrinkWrap: true,
                      physics: const NeverScrollableScrollPhysics(),
                      itemCount: exploreItems.length,
                      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                        crossAxisCount: 2,
                        mainAxisSpacing: 18,
                        crossAxisSpacing: 14,
                        childAspectRatio: 2.45,
                      ),
                      itemBuilder: (_, i) {
                        final (title, sub, path) = exploreItems[i];
                        return InkWell(
                          onTap: () => _openFolderPath(path),
                          borderRadius: BorderRadius.circular(14),
                          child: Row(
                            children: [
                              _pinkExploreFolderIcon(),
                              const SizedBox(width: 12),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    Text(
                                      sub,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 10.5,
                                        fontFamily: 'monospace',
                                        color: Color(0xFF9CA3AF),
                                      ),
                                    ),
                                    const SizedBox(height: 3),
                                    Text(
                                      title,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 14,
                                        fontWeight: FontWeight.w700,
                                        fontFamily: 'monospace',
                                        color: Color(0xFF111827),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ],
                          ),
                        );
                      },
                    ),

                    if (_roots.length > 5) ...[
                      const SizedBox(height: 18),
                      const Text('Drives', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, fontFamily: 'monospace', color: Color(0xFF6B7280))),
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: _roots.map((r) {
                          final label = (r['label'] ?? r['name'] ?? r['path'] ?? '').toString();
                          final path = (r['path'] ?? '').toString();
                          return ActionChip(
                            backgroundColor: const Color(0xFFFAF8F5),
                            avatar: const Icon(Icons.storage_rounded, size: 15, color: Color(0xFFEBB665)),
                            label: Text(label, style: const TextStyle(fontSize: 12)),
                            onPressed: () => _openFolderPath(path),
                          );
                        }).toList(),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _pinkExploreFolderIcon({double width = 50, double height = 44}) {
    return SizedBox(
      width: width,
      height: height,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: width * 0.4,
            height: (height * 0.14).clamp(4.0, 7.0),
            decoration: const BoxDecoration(
              color: Color(0xFFFFD1DC),
              borderRadius: BorderRadius.vertical(top: Radius.circular(4)),
            ),
          ),
          Expanded(
            child: Container(
              width: double.infinity,
              decoration: BoxDecoration(
                gradient: const LinearGradient(
                  colors: [Color(0xFFFFDCE5), Color(0xFFFFC9D6)],
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                ),
                borderRadius: const BorderRadius.only(
                  topRight: Radius.circular(10),
                  bottomLeft: Radius.circular(10),
                  bottomRight: Radius.circular(10),
                ),
                boxShadow: [
                  BoxShadow(
                    color: const Color(0xFFFFC9D6).withValues(alpha: 0.45),
                    blurRadius: 10,
                    offset: const Offset(0, 4),
                  ),
                ],
              ),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Container(
                  margin: EdgeInsets.only(left: width * 0.14),
                  width: 3,
                  height: height * 0.32,
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.85),
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // Screen 2 (Right Image): Minimal Clean Inside Folder View
  Widget _buildInsideFolderView() {
    final items = _filteredItems;
    final countStr = '${items.length.toString().padLeft(2, '0')} files';
    return Container(
      color: Colors.white,
      child: SafeArea(
        bottom: false,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
              child: Row(
                children: [
                  IconButton(
                    icon: const Icon(Icons.subdirectory_arrow_left_rounded, size: 22, color: Color(0xFF111827)),
                    onPressed: _goBack,
                  ),
                  if (_showSearch)
                    Expanded(
                      child: TextField(
                        controller: _searchCtrl,
                        autofocus: true,
                        onChanged: (v) => setState(() => _searchQuery = v),
                        decoration: InputDecoration(
                          hintText: 'Search...',
                          isDense: true,
                          filled: true,
                          fillColor: const Color(0xFFFAF8F5),
                          border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide.none),
                        ),
                      ),
                    )
                  else
                    const Spacer(),
                  IconButton(
                    icon: Icon(_showSearch ? Icons.close_rounded : Icons.search_rounded, size: 20, color: const Color(0xFF9CA3AF)),
                    onPressed: () {
                      setState(() {
                        _showSearch = !_showSearch;
                        if (!_showSearch) {
                          _searchCtrl.clear();
                          _searchQuery = '';
                        }
                      });
                    },
                  ),
                  IconButton(
                    icon: const Icon(Icons.refresh_rounded, size: 20, color: Color(0xFF9CA3AF)),
                    onPressed: () => _openFolderPath(_currentPath, forceRefresh: true),
                  ),
                ],
              ),
            ),

            Padding(
              padding: const EdgeInsets.fromLTRB(22, 8, 22, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _folderTitle,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 25,
                      fontWeight: FontWeight.w800,
                      fontFamily: 'monospace',
                      color: Color(0xFF111827),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text(
                        countStr,
                        style: const TextStyle(
                          fontSize: 12.5,
                          fontFamily: 'monospace',
                          color: Color(0xFF9CA3AF),
                        ),
                      ),
                      GestureDetector(
                        onTap: () => setState(() => _gridView = !_gridView),
                        child: Text(
                          _gridView ? 'List' : 'Grid',
                          style: const TextStyle(
                            fontSize: 12.5,
                            fontFamily: 'monospace',
                            color: Color(0xFF9CA3AF),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),

            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _error != null
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(_error!, textAlign: TextAlign.center, style: const TextStyle(color: Color(0xFFDC2626))),
                                const SizedBox(height: 10),
                                OutlinedButton(onPressed: () => _openFolderPath(_currentPath, forceRefresh: true), child: const Text('Retry')),
                              ],
                            ),
                          ),
                        )
                      : items.isEmpty
                          ? const Center(child: Text('Empty folder', style: TextStyle(color: Color(0xFF9CA3AF), fontFamily: 'monospace')))
                          : (_gridView ? _buildGrid(items) : _buildList(items)),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildList(List<Map<String, dynamic>> items) {
    // Priority for bento grid:
    // 1. Photos / Videos (if any)
    // 2. Else Folders (if any)
    // 3. Else Files (if any)
    // If empty, no bento grid at all.
    final mediaItems = items.where((it) {
      if (_isDir(it)) return false;
      final name = (it['name'] ?? '').toString();
      return _isImage(name) || _isVideo(name);
    }).toList();
    final folderItems = items.where(_isDir).toList();

    final featured = (mediaItems.isNotEmpty
            ? mediaItems.take(4)
            : (folderItems.isNotEmpty ? folderItems.take(4) : items.take(4)))
        .toList();
    final featuredPaths = featured.map((e) => (e['path'] ?? '').toString()).toSet();
    final rest = items.where((e) => !featuredPaths.contains((e['path'] ?? '').toString())).toList();

    Widget? bentoSection;
    if (featured.length == 1) {
      bentoSection = _buildPreviewBox(featured[0], height: 190);
    } else if (featured.length == 2) {
      bentoSection = Row(
        children: [
          Expanded(child: _buildPreviewBox(featured[0], height: 168)),
          const SizedBox(width: 12),
          Expanded(child: _buildPreviewBox(featured[1], height: 168)),
        ],
      );
    } else if (featured.length == 3) {
      bentoSection = Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: _buildPreviewBox(featured[0], height: 244)),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              children: [
                _buildPreviewBox(featured[1], height: 116),
                const SizedBox(height: 12),
                _buildPreviewBox(featured[2], height: 116),
              ],
            ),
          ),
        ],
      );
    } else if (featured.length >= 4) {
      bentoSection = Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Column(
              children: [
                _buildPreviewBox(featured[0], height: 230),
                const SizedBox(height: 12),
                _buildPreviewBox(featured[3], height: 68, isPill: true),
              ],
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              children: [
                _buildPreviewBox(featured[1], height: 149),
                const SizedBox(height: 12),
                _buildPreviewBox(featured[2], height: 149),
              ],
            ),
          ),
        ],
      );
    }

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 4, 20, 96),
      children: [
        if (bentoSection != null) ...[
          bentoSection,
          const SizedBox(height: 16),
        ],
        ...rest.map((it) {
          final isDir = _isDir(it);
          final name = (it['name'] ?? '').toString();
          final path = (it['path'] ?? '').toString();
          final size = (it['size'] as num?)?.toInt();
          final canPreview = isDir || _isPreviewable(name);
          final id = widget.selectedDeviceId ?? '';
          if (!isDir && (_isImage(name) || _isVideo(name))) _maybeLoadThumb(it);
          final rowThumb = _thumbCache['$id::$path'];
          return Column(
            children: [
              ListTile(
                contentPadding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                leading: rowThumb != null
                    ? ClipRRect(
                        borderRadius: BorderRadius.circular(10),
                        child: Image.memory(rowThumb, width: 44, height: 44, fit: BoxFit.cover, cacheWidth: 160),
                      )
                    : _fileIcon(name, isDir),
                title: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14.5, color: Color(0xFF0F172A))),
                subtitle: Text(isDir ? 'Folder' : _fmtSize(it['size']), style: const TextStyle(fontSize: 12, color: Color(0xFF94A3B8))),
                trailing: canPreview
                    ? PopupMenuButton<String>(
                        icon: const Icon(Icons.more_vert_rounded, color: Color(0xFF64748B)),
                        onSelected: (v) async {
                          if (v == 'open') {
                            await _openItem(it);
                          } else if (v == 'download') {
                            if (isDir) {
                              await _downloadFolder(path, name);
                            } else {
                              await _downloadAndSaveFile(path, name, size: size);
                            }
                          }
                        },
                        itemBuilder: (_) => [
                          PopupMenuItem(value: 'open', child: Text(isDir ? 'Open Folder' : 'Open / Preview')),
                          PopupMenuItem(value: 'download', child: Text(isDir ? 'Download (.zip)' : 'Download')),
                        ],
                      )
                    : GestureDetector(
                        onTap: () => _downloadAndSaveFile(path, name, size: size),
                        child: _downloadAssetBtn(),
                      ),
                onTap: () => _openItem(it),
              ),
              const Divider(height: 1, color: Color(0xFFF1F5F9)),
            ],
          );
        }),
      ],
    );
  }

  Widget _buildPreviewBox(Map<String, dynamic> it, {double height = 116, bool isPill = false}) {
    final id = widget.selectedDeviceId ?? '';
    final isDir = _isDir(it);
    final name = (it['name'] ?? '').toString();
    final path = (it['path'] ?? '').toString();
    if (!isDir && (_isImage(name) || _isVideo(name))) _maybeLoadThumb(it);
    final thumb = _thumbCache['$id::$path'];
    final isVid = !isDir && _isVideo(name);

    return GestureDetector(
      onTap: () => _openItem(it),
      child: Container(
        height: height,
        decoration: BoxDecoration(
          color: isPill ? const Color(0xFFD8D1B8) : const Color(0xFFF5F2EC),
          borderRadius: BorderRadius.circular(24),
        ),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (thumb != null)
              Image.memory(thumb, fit: BoxFit.cover, cacheWidth: 420, filterQuality: FilterQuality.medium)
            else if (!isDir && _isImage(name))
              Container(
                color: const Color(0xFFF5F2EC),
                child: const Center(
                  child: SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)),
                ),
              )
            else
              Container(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    colors: isDir
                        ? const [Color(0xFFFFE5EC), Color(0xFFFFD1DC)]
                        : (isPill
                            ? const [Color(0xFFD8D1B8), Color(0xFFCBBFA0)]
                            : const [Color(0xFFEBE5D5), Color(0xFFD8D0BC)]),
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                ),
                child: isVid
                    ? const SizedBox.shrink()
                    : Center(child: _fileIcon(name, isDir, size: isPill ? 32 : 42)),
              ),
            if (isVid)
              Center(
                child: Container(
                  width: 40,
                  height: 40,
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.92),
                    shape: BoxShape.circle,
                    boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.15), blurRadius: 8)],
                  ),
                  child: const Icon(Icons.play_arrow_rounded, size: 22, color: Color(0xFF111827)),
                ),
              ),
            if (thumb == null)
              Positioned(
                left: 10,
                right: 10,
                bottom: 8,
                child: Text(
                  name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.center,
                  style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: Color(0xFF4B5563)),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildGrid(List<Map<String, dynamic>> items) {
    return GridView.builder(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 96),
      itemCount: items.length,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 3,
        mainAxisSpacing: 10,
        crossAxisSpacing: 10,
        childAspectRatio: 0.9,
      ),
      itemBuilder: (_, i) {
        final it = items[i];
        final isDir = _isDir(it);
        final name = (it['name'] ?? '').toString();
        return InkWell(
          onTap: () => _openItem(it),
          borderRadius: BorderRadius.circular(14),
          child: Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: const Color(0xFFFAF8F5),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: const Color(0xFFEAE5DC)),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                _fileIcon(name, isDir, size: 38),
                const SizedBox(height: 8),
                Text(name, maxLines: 2, textAlign: TextAlign.center, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600)),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _downloadAssetBtn() {
    return ClipRRect(
      borderRadius: BorderRadius.circular(11),
      child: Image.asset('assets/icons/icon_download.jpg', width: 36, height: 36, fit: BoxFit.cover),
    );
  }

  Widget _fileIcon(String name, bool isDir, {double size = 44}) {
    if (isDir) {
      return _pinkExploreFolderIcon(width: size, height: size * 0.88);
    }
    final lower = name.toLowerCase();
    final String assetPath;
    if (lower.endsWith('.pdf')) {
      assetPath = 'assets/icons/icon_pdf.jpg';
    } else if (_isVideo(lower)) {
      assetPath = 'assets/icons/icon_video.jpg';
    } else if (lower.endsWith('.mp3') || lower.endsWith('.wav') || lower.endsWith('.m4a') || lower.endsWith('.aac') || lower.endsWith('.ogg') || lower.endsWith('.flac')) {
      assetPath = 'assets/icons/icon_audio.png';
    } else if (lower.endsWith('.doc') || lower.endsWith('.docx') || lower.endsWith('.rtf') || lower.endsWith('.odt')) {
      assetPath = 'assets/icons/icon_doc.png';
    } else if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.md')) {
      assetPath = 'assets/icons/icon_txt.png';
    } else if (lower.endsWith('.key') || lower.endsWith('.pem') || lower.endsWith('.crt') || lower.endsWith('.pub') || lower.endsWith('.p12')) {
      assetPath = 'assets/icons/icon_key.png';
    } else if (lower.endsWith('.csv') || lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
      assetPath = 'assets/icons/icon_sheet.png';
    } else if (lower.endsWith('.zip') || lower.endsWith('.rar') || lower.endsWith('.7z') || lower.endsWith('.tar') || lower.endsWith('.gz')) {
      assetPath = 'assets/icons/icon_zip.png';
    } else if (lower.endsWith('.apk')) {
      assetPath = 'assets/icons/icon_apk.png';
    } else if (lower.endsWith('.json')) {
      assetPath = 'assets/icons/icon_json.png';
    } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      assetPath = 'assets/icons/icon_html.png';
    } else {
      assetPath = 'assets/icons/icon_file.jpg';
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(10),
      child: Image.asset(assetPath, width: size, height: size, fit: BoxFit.cover),
    );
  }
}

class _FullPageImageViewer extends StatelessWidget {
  final String name;
  final Uint8List bytes;
  final VoidCallback onDownload;

  const _FullPageImageViewer({
    required this.name,
    required this.bytes,
    required this.onDownload,
  });

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        elevation: 0,
        title: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
        actions: [
          PopupMenuButton<String>(
            icon: const Icon(Icons.more_vert_rounded, color: Colors.white),
            onSelected: (v) {
              if (v == 'download') onDownload();
            },
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'download', child: Text('Download')),
            ],
          ),
        ],
      ),
      body: Center(
        child: InteractiveViewer(
          minScale: 0.5,
          maxScale: 5.0,
          child: Image.memory(bytes, fit: BoxFit.contain),
        ),
      ),
    );
  }
}

class _FullPageVideoViewer extends StatefulWidget {
  final String name;
  final File? file;
  final String? deviceId;
  final String? remotePath;
  final int? totalSize;
  final VoidCallback onDownload;

  const _FullPageVideoViewer({
    required this.name,
    this.file,
    this.deviceId,
    this.remotePath,
    this.totalSize,
    required this.onDownload,
  });

  @override
  State<_FullPageVideoViewer> createState() => _FullPageVideoViewerState();
}

class _FullPageVideoViewerState extends State<_FullPageVideoViewer> {
  VideoPlayerController? _ctrl;
  bool _ready = false;
  bool _landscape = false;
  double _volume = 1.0;
  double _downloadProgress = 0.0;
  String _loadingLabel = 'Loading video...';
  String? _error;

  @override
  void initState() {
    super.initState();
    _initPlayer();
  }

  File _cacheFileFor(String devId, String remotePath, String name) {
    final ext = name.contains('.') ? name.split('.').last.toLowerCase() : 'mp4';
    final key = base64Url.encode(utf8.encode('$devId::$remotePath')).replaceAll('=', '');
    final short = key.length > 64 ? key.substring(key.length - 64) : key;
    return File('${Directory.systemTemp.path}/zenvora_video_cache/$short.$ext');
  }

  Future<void> _initPlayer() async {
    try {
      File? playFile = widget.file;
      if (playFile == null && widget.deviceId != null && widget.remotePath != null) {
        final devId = widget.deviceId!;
        final rPath = widget.remotePath!;
        final cached = _cacheFileFor(devId, rPath, widget.name);
        if (await cached.exists() && await cached.length() > 0) {
          playFile = cached;
        } else {
          await cached.parent.create(recursive: true);
          final tmp = File('${cached.path}.part');
          int total = widget.totalSize ?? 0;
          int offset = 0;
          const int chunkSize = 2 * 1024 * 1024; // 2MB fast chunks
          final sink = tmp.openWrite();
          try {
            while (mounted) {
              final res = await ApiClient.execFile(
                devId,
                'FILE_DOWNLOAD',
                rPath,
                extra: {'offset': offset, 'length': chunkSize},
              );
              final fr = (res['file_result'] as Map?) ?? res;
              if (fr['error'] != null) {
                throw Exception(fr['error'].toString());
              }
              if (total <= 0 && fr['size'] is num) {
                total = (fr['size'] as num).toInt();
              }
              final b64 = (fr['content_b64'] ?? '').toString();
              final bytes = b64.isNotEmpty ? base64Decode(b64) : Uint8List(0);
              if (bytes.isNotEmpty) {
                sink.add(bytes);
                offset += bytes.length;
              }
              if (mounted) {
                final pct = total > 0 ? (offset / total).clamp(0.0, 1.0) : 0.0;
                final mbLoaded = (offset / (1024 * 1024)).toStringAsFixed(1);
                final mbTotal = total > 0 ? (total / (1024 * 1024)).toStringAsFixed(1) : '?';
                setState(() {
                  _downloadProgress = pct;
                  _loadingLabel = 'Loading $mbLoaded / $mbTotal MB (${(pct * 100).round()}%)';
                });
              }
              final eof = fr['eof'] == true || bytes.isEmpty || (total > 0 && offset >= total);
              if (eof) break;
            }
          } finally {
            await sink.flush();
            await sink.close();
          }
          if (!mounted) {
            if (await tmp.exists()) await tmp.delete();
            return;
          }
          await tmp.rename(cached.path);
          playFile = cached;
        }
      }

      if (playFile != null) {
        _ctrl = VideoPlayerController.file(playFile);
        await _ctrl!.initialize();
        await _ctrl!.setVolume(_volume);
        _ctrl!.addListener(() {
          if (mounted) setState(() {});
        });
        if (!mounted) return;
        setState(() => _ready = true);
        await _ctrl!.play();
      }
    } catch (e) {
      if (mounted) {
        setState(() => _error = ServerConfig.formatError(e, 'Unable to play video.'));
      }
    }
  }

  Future<void> _toggleOrientation() async {
    final next = !_landscape;
    setState(() => _landscape = next);
    if (next) {
      await SystemChrome.setPreferredOrientations([
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ]);
      await SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    } else {
      await SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
      await SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    }
  }

  Future<void> _seekRelative(int seconds) async {
    final c = _ctrl;
    if (c == null) return;
    final dur = c.value.duration;
    final pos = c.value.position + Duration(seconds: seconds);
    final clamped = pos < Duration.zero ? Duration.zero : (pos > dur ? dur : pos);
    await c.seekTo(clamped);
  }

  String _fmtDur(Duration d) {
    final mins = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final secs = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    if (d.inHours > 0) return '${d.inHours}:$mins:$secs';
    return '$mins:$secs';
  }

  @override
  void dispose() {
    if (_landscape) {
      SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
      SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    }
    _ctrl?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = _ctrl;
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        elevation: 0,
        title: Text(widget.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
        actions: [
          IconButton(
            tooltip: _landscape ? 'Portrait' : 'Fullscreen Landscape',
            onPressed: _toggleOrientation,
            icon: Icon(_landscape ? Icons.fullscreen_exit_rounded : Icons.screen_rotation_rounded, color: Colors.white),
          ),
          PopupMenuButton<String>(
            icon: const Icon(Icons.more_vert_rounded, color: Colors.white),
            onSelected: (v) {
              if (v == 'download') widget.onDownload();
            },
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'download', child: Text('Download')),
            ],
          ),
        ],
      ),
      body: Center(
        child: _error != null
            ? Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(_error!, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white70)),
                    const SizedBox(height: 12),
                    FilledButton(onPressed: widget.onDownload, child: const Text('Download Video')),
                  ],
                ),
              )
            : (!_ready || ctrl == null)
                ? Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 36),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        SizedBox(
                          width: 54,
                          height: 54,
                          child: CircularProgressIndicator(
                            value: _downloadProgress > 0 ? _downloadProgress : null,
                            color: const Color(0xFF0EA5E9),
                            backgroundColor: Colors.white24,
                            strokeWidth: 3.5,
                          ),
                        ),
                        const SizedBox(height: 16),
                        Text(_loadingLabel, style: const TextStyle(color: Colors.white, fontSize: 13.5, fontWeight: FontWeight.w500)),
                      ],
                    ),
                  )
                : Column(
                    children: [
                      Expanded(
                        child: GestureDetector(
                          onTap: () => ctrl.value.isPlaying ? ctrl.pause() : ctrl.play(),
                          child: Stack(
                            alignment: Alignment.center,
                            children: [
                              Center(
                                child: AspectRatio(
                                  aspectRatio: ctrl.value.aspectRatio > 0 ? ctrl.value.aspectRatio : 16 / 9,
                                  child: VideoPlayer(ctrl),
                                ),
                              ),
                              if (!ctrl.value.isPlaying)
                                Container(
                                  width: 60,
                                  height: 60,
                                  decoration: BoxDecoration(
                                    color: Colors.black.withValues(alpha: 0.55),
                                    shape: BoxShape.circle,
                                  ),
                                  child: const Icon(Icons.play_arrow_rounded, color: Colors.white, size: 36),
                                ),
                            ],
                          ),
                        ),
                      ),
                      SafeArea(
                        top: false,
                        child: Container(
                          color: Colors.black.withValues(alpha: 0.78),
                          padding: const EdgeInsets.fromLTRB(14, 6, 14, 12),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Row(
                                children: [
                                  Text(_fmtDur(ctrl.value.position), style: const TextStyle(color: Colors.white70, fontSize: 11.5)),
                                  Expanded(
                                    child: SliderTheme(
                                      data: SliderTheme.of(context).copyWith(
                                        thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 6),
                                        trackHeight: 3,
                                      ),
                                      child: Slider(
                                        value: ctrl.value.position.inMilliseconds.toDouble().clamp(0, ctrl.value.duration.inMilliseconds.toDouble().clamp(1, double.infinity)),
                                        max: ctrl.value.duration.inMilliseconds.toDouble().clamp(1, double.infinity),
                                        activeColor: const Color(0xFF0EA5E9),
                                        inactiveColor: Colors.white24,
                                        onChanged: (v) => ctrl.seekTo(Duration(milliseconds: v.round())),
                                      ),
                                    ),
                                  ),
                                  Text(_fmtDur(ctrl.value.duration), style: const TextStyle(color: Colors.white70, fontSize: 11.5)),
                                ],
                              ),
                              Row(
                                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                                children: [
                                  IconButton(
                                    icon: Icon(_volume == 0 ? Icons.volume_off_rounded : Icons.volume_up_rounded, color: Colors.white, size: 22),
                                    onPressed: () {
                                      setState(() => _volume = _volume == 0 ? 1.0 : 0.0);
                                      ctrl.setVolume(_volume);
                                    },
                                  ),
                                  IconButton(
                                    icon: const Icon(Icons.replay_10_rounded, color: Colors.white, size: 28),
                                    onPressed: () => _seekRelative(-10),
                                  ),
                                  Container(
                                    width: 46,
                                    height: 46,
                                    decoration: const BoxDecoration(color: Color(0xFF0EA5E9), shape: BoxShape.circle),
                                    child: IconButton(
                                      icon: Icon(ctrl.value.isPlaying ? Icons.pause_rounded : Icons.play_arrow_rounded, color: Colors.white, size: 26),
                                      onPressed: () => ctrl.value.isPlaying ? ctrl.pause() : ctrl.play(),
                                    ),
                                  ),
                                  IconButton(
                                    icon: const Icon(Icons.forward_10_rounded, color: Colors.white, size: 28),
                                    onPressed: () => _seekRelative(10),
                                  ),
                                  IconButton(
                                    icon: Icon(_landscape ? Icons.fullscreen_exit_rounded : Icons.fullscreen_rounded, color: Colors.white, size: 24),
                                    onPressed: _toggleOrientation,
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
      ),
    );
  }
}
