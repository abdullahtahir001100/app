import 'package:flutter/material.dart';
import '../theme/zenvora_theme.dart';

class ZenvoraLogo extends StatelessWidget {
  final double size;
  final Color color;
  const ZenvoraLogo({super.key, this.size = 36, this.color = const Color(0xFF0EA5E9)});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(size * 0.24),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF0EA5E9).withValues(alpha: 0.22),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Image.asset(
        'assets/icons/zenvora_logo.jpg',
        width: size,
        height: size,
        fit: BoxFit.cover,
      ),
    );
  }
}

class AuthLayout extends StatelessWidget {
  final String title;
  final String subtitle;
  final Widget child;
  final Widget? topRight;
  final bool brandHeader;

  const AuthLayout({
    super.key,
    required this.title,
    required this.subtitle,
    required this.child,
    this.topRight,
    this.brandHeader = false,
  });

  @override
  Widget build(BuildContext context) {
    final isWide = MediaQuery.of(context).size.width >= 900;
    final canPop = Navigator.of(context).canPop();
    return Scaffold(
      backgroundColor: ZenvoraTheme.bg,
      body: Row(
        children: [
          if (isWide)
            Expanded(
              child: Container(
                decoration: BoxDecoration(
                  color: ZenvoraTheme.surface.withValues(alpha: 0.6),
                  border: const Border(right: BorderSide(color: ZenvoraTheme.border)),
                ),
                child: const Stack(
                  children: [
                    Center(child: ZenvoraLogo(size: 130)),
                    Positioned(
                      left: 32,
                      right: 32,
                      bottom: 36,
                      child: Column(
                        children: [
                          Text(
                            'Enterprise Device Management',
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg),
                          ),
                          SizedBox(height: 6),
                          Text(
                            'Real-time monitoring, security controls & seamless device management',
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          Expanded(
            child: SafeArea(
              child: Column(
                children: [
                  if (canPop || topRight != null || (!isWide && !brandHeader))
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 12, 20, 4),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          if (canPop)
                            IconButton(
                              onPressed: () => Navigator.of(context).maybePop(),
                              icon: const Icon(Icons.arrow_back, size: 22, color: ZenvoraTheme.fg),
                            )
                          else if (!isWide && !brandHeader)
                            const Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                ZenvoraLogo(size: 34),
                                SizedBox(width: 10),
                                Text(
                                  'Zenvora',
                                  style: TextStyle(
                                    fontSize: 20,
                                    fontWeight: FontWeight.w700,
                                    letterSpacing: -0.3,
                                    color: ZenvoraTheme.fg,
                                  ),
                                ),
                              ],
                            )
                          else
                            const SizedBox.shrink(),
                          if (topRight != null) topRight!,
                        ],
                      ),
                    ),
                  Expanded(
                    child: Center(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.fromLTRB(24, 16, 24, 32),
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 420),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              if (brandHeader) ...[
                                const Row(
                                  children: [
                                    ZenvoraLogo(size: 56),
                                    SizedBox(width: 14),
                                    Text(
                                      'Zenvora',
                                      style: TextStyle(
                                        fontSize: 32,
                                        fontWeight: FontWeight.w700,
                                        letterSpacing: -0.6,
                                        color: ZenvoraTheme.fg,
                                      ),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 12),
                              ] else ...[
                                Text(
                                  title,
                                  style: const TextStyle(
                                    fontSize: 26,
                                    fontWeight: FontWeight.w700,
                                    letterSpacing: -0.4,
                                    color: ZenvoraTheme.fg,
                                  ),
                                ),
                                const SizedBox(height: 6),
                              ],
                              Text(
                                subtitle,
                                style: const TextStyle(fontSize: 14, color: ZenvoraTheme.muted, height: 1.4),
                              ),
                              const SizedBox(height: 26),
                              child,
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class MonoFieldLabel extends StatelessWidget {
  final String text;
  final Widget? trailing;
  const MonoFieldLabel(this.text, {super.key, this.trailing});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 7),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(
            text.toUpperCase(),
            style: const TextStyle(
              fontSize: 11,
              fontFamily: 'monospace',
              letterSpacing: 1.1,
              fontWeight: FontWeight.w600,
              color: ZenvoraTheme.muted,
            ),
          ),
          if (trailing != null) trailing!,
        ],
      ),
    );
  }
}
