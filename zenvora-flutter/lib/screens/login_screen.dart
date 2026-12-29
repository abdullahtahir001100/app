import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/auth_layout.dart';
import 'main_shell.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key});

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _emailCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  bool _loading = false;
  bool _obscure = true;
  String? _error;

  Future<void> _login() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final res = await ApiClient.login(_emailCtrl.text, _passCtrl.text);
      if (res['success'] == true) {
        if (!mounted) return;
        Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => const MainShell()));
      } else {
        setState(() => _error = (res['message'] ?? 'Authentication failed.').toString());
      }
    } catch (e) {
      setState(() => _error = ServerConfig.formatError(e, 'Authentication failed.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AuthLayout(
      title: 'Zenvora',
      subtitle: 'Identify yourself to enter the Zenvora central control console.',
      brandHeader: true,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error != null) _ErrorBanner(_error!),
          const MonoFieldLabel('Security Email'),
          TextField(
            controller: _emailCtrl,
            keyboardType: TextInputType.emailAddress,
            onChanged: (_) => _error != null ? setState(() => _error = null) : null,
            decoration: const InputDecoration(hintText: 'operator@zenvora.local'),
          ),
          const SizedBox(height: 16),
          MonoFieldLabel(
            'Access Token / Password',
            trailing: GestureDetector(
              onTap: () => Navigator.of(context).push(
                MaterialPageRoute(builder: (_) => const ForgotPasswordScreen()),
              ),
              child: const Text(
                'Forgot?',
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Color(0xFF0EA5E9)),
              ),
            ),
          ),
          TextField(
            controller: _passCtrl,
            obscureText: _obscure,
            onChanged: (_) => _error != null ? setState(() => _error = null) : null,
            onSubmitted: (_) => _login(),
            decoration: InputDecoration(
              hintText: '••••••••',
              suffixIcon: IconButton(
                icon: Icon(_obscure ? Icons.visibility : Icons.visibility_off, size: 18),
                onPressed: () => setState(() => _obscure = !_obscure),
              ),
            ),
          ),
          const SizedBox(height: 20),
          ElevatedButton.icon(
            onPressed: _loading ? null : _login,
            icon: _loading
                ? const SizedBox(
                    height: 16,
                    width: 16,
                    child: CircularProgressIndicator(strokeWidth: 2, color: ZenvoraTheme.bg),
                  )
                : const Icon(Icons.verified_user_outlined, size: 17),
            label: Text(_loading ? 'Authorizing Node...' : 'Login'),
          ),
          const SizedBox(height: 22),
          Row(
            children: [
              const Expanded(child: Divider(color: ZenvoraTheme.border)),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 10),
                child: Text(
                  'OR SECURE SIGN-IN VIA',
                  style: TextStyle(fontSize: 10, fontFamily: 'monospace', color: ZenvoraTheme.muted.withValues(alpha: 0.9)),
                ),
              ),
              const Expanded(child: Divider(color: ZenvoraTheme.border)),
            ],
          ),
          const SizedBox(height: 14),
          OutlinedButton(
            onPressed: _loading
                ? null
                : () async {
                    try {
                      final base = await ServerConfig.getServerUrl();
                      const ch = MethodChannel('com.zenvora.app/browser');
                      await ch.invokeMethod('openUrl', {'url': '$base/api/auth/google'});
                    } catch (_) {
                      if (mounted) {
                        setState(() => _error = 'Google sign-in is not available on this device.');
                      }
                    }
                  },
            style: OutlinedButton.styleFrom(
              minimumSize: const Size.fromHeight(46),
              backgroundColor: ZenvoraTheme.card,
              side: const BorderSide(color: ZenvoraTheme.border),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                CustomPaint(size: const Size(18, 18), painter: _GoogleLogoPainter()),
                const SizedBox(width: 10),
                const Text(
                  'Continue with Google Account',
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: ZenvoraTheme.fg),
                ),
              ],
            ),
          ),
          const SizedBox(height: 20),
          Container(
            padding: const EdgeInsets.only(top: 14),
            decoration: const BoxDecoration(
              border: Border(top: BorderSide(color: ZenvoraTheme.border)),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                const Text(
                  "Don't have an account? ",
                  style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted),
                ),
                GestureDetector(
                  onTap: () => Navigator.of(context).push(
                    MaterialPageRoute(builder: (_) => const RegisterScreen()),
                  ),
                  child: const Text(
                    'Register',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: Color(0xFF0EA5E9),
                      decoration: TextDecoration.underline,
                      decorationColor: Color(0xFF0EA5E9),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _GoogleLogoPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final c = Offset(size.width / 2, size.height / 2);
    final r = size.width * 0.42;
    final sw = size.width * 0.19;
    final rect = Rect.fromCircle(center: c, radius: r);

    void arc(double startDeg, double sweepDeg, Color color) {
      canvas.drawArc(
        rect,
        startDeg * 3.14159265 / 180,
        sweepDeg * 3.14159265 / 180,
        false,
        Paint()
          ..color = color
          ..style = PaintingStyle.stroke
          ..strokeWidth = sw
          ..strokeCap = StrokeCap.butt,
      );
    }

    arc(-42, -98, const Color(0xFFEA4335)); // Red top
    arc(-140, -78, const Color(0xFFFBBC05)); // Yellow left
    arc(142, -100, const Color(0xFF34A853)); // Green bottom
    arc(42, -42, const Color(0xFF4285F4)); // Blue right

    canvas.drawLine(
      Offset(c.dx, c.dy),
      Offset(c.dx + r + sw * 0.45, c.dy),
      Paint()
        ..color = const Color(0xFF4285F4)
        ..strokeWidth = sw
        ..strokeCap = StrokeCap.butt,
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  final _nameCtrl = TextEditingController();
  final _emailCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  final _confirmCtrl = TextEditingController();
  bool _loading = false;
  String? _error;

  Future<void> _submit() async {
    if (_passCtrl.text != _confirmCtrl.text) {
      setState(() => _error = 'Passwords do not match.');
      return;
    }
    if (_passCtrl.text.length < 6) {
      setState(() => _error = 'Password must be at least 6 characters.');
      return;
    }
    setState(() { _loading = true; _error = null; });
    try {
      final res = await ApiClient.register(_nameCtrl.text, _emailCtrl.text, _passCtrl.text);
      if (res['success'] == true) {
        if (!mounted) return;
        Navigator.of(context).pushAndRemoveUntil(
          MaterialPageRoute(builder: (_) => const MainShell()),
          (_) => false,
        );
      } else {
        setState(() => _error = (res['message'] ?? 'Registration failed.').toString());
      }
    } catch (e) {
      setState(() => _error = ServerConfig.formatError(e, 'Authentication failed.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AuthLayout(
      title: 'Create Workspace Account',
      subtitle: 'Register to Zenvora to manage your devices, vaults, and agent nodes.',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error != null) _ErrorBanner(_error!),
          const MonoFieldLabel('Operator Full Name'),
          TextField(controller: _nameCtrl, decoration: const InputDecoration(hintText: 'Alex Mercer')),
          const SizedBox(height: 14),
          const MonoFieldLabel('Security Email Address'),
          TextField(
            controller: _emailCtrl,
            keyboardType: TextInputType.emailAddress,
            decoration: const InputDecoration(hintText: 'alex@zenvora.local'),
          ),
          const SizedBox(height: 14),
          const MonoFieldLabel('Password (min 6 characters)'),
          TextField(controller: _passCtrl, obscureText: true, decoration: const InputDecoration(hintText: '••••••••')),
          const SizedBox(height: 14),
          const MonoFieldLabel('Confirm Password'),
          TextField(controller: _confirmCtrl, obscureText: true, decoration: const InputDecoration(hintText: '••••••••')),
          const SizedBox(height: 20),
          ElevatedButton.icon(
            onPressed: _loading ? null : _submit,
            icon: const Icon(Icons.person_add_alt_1_outlined, size: 17),
            label: Text(_loading ? 'Creating Account...' : 'Create Account'),
          ),
          const SizedBox(height: 16),
          Center(
            child: TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('Already have an account? Back to Login', style: TextStyle(fontSize: 12, fontFamily: 'monospace')),
            ),
          ),
        ],
      ),
    );
  }
}

class ForgotPasswordScreen extends StatefulWidget {
  const ForgotPasswordScreen({super.key});

  @override
  State<ForgotPasswordScreen> createState() => _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends State<ForgotPasswordScreen> {
  final _emailCtrl = TextEditingController();
  bool _loading = false;
  String? _error;

  Future<void> _submit() async {
    setState(() { _loading = true; _error = null; });
    try {
      final res = await ApiClient.forgotPassword(_emailCtrl.text);
      if (res['success'] == true) {
        if (!mounted) return;
        Navigator.of(context).push(
          MaterialPageRoute(builder: (_) => VerifyOtpScreen(email: _emailCtrl.text.trim())),
        );
      } else {
        setState(() => _error = (res['message'] ?? 'Request failed').toString());
      }
    } catch (e) {
      setState(() => _error = ServerConfig.formatError(e, 'Authentication failed.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AuthLayout(
      title: 'Reset Account Access',
      subtitle: 'Enter your verified security email to recover your credentials and unlock agent nodes.',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error != null) _ErrorBanner(_error!),
          const MonoFieldLabel('Security Email Address'),
          TextField(
            controller: _emailCtrl,
            keyboardType: TextInputType.emailAddress,
            decoration: const InputDecoration(hintText: 'operator@zenvora.local'),
          ),
          const SizedBox(height: 20),
          ElevatedButton.icon(
            onPressed: _loading ? null : _submit,
            icon: const Icon(Icons.vpn_key_outlined, size: 17),
            label: Text(_loading ? 'Sending Recovery Code...' : 'Send Recovery Code'),
          ),
          const SizedBox(height: 16),
          Center(
            child: TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('← Back to Login', style: TextStyle(fontSize: 12, fontFamily: 'monospace')),
            ),
          ),
        ],
      ),
    );
  }
}

class VerifyOtpScreen extends StatefulWidget {
  final String email;
  const VerifyOtpScreen({super.key, required this.email});

  @override
  State<VerifyOtpScreen> createState() => _VerifyOtpScreenState();
}

class _VerifyOtpScreenState extends State<VerifyOtpScreen> {
  final List<TextEditingController> _ctrls = List.generate(6, (_) => TextEditingController());
  final List<FocusNode> _nodes = List.generate(6, (_) => FocusNode());
  bool _loading = false;
  bool _resending = false;
  int _cooldown = 0;
  Timer? _timer;
  String? _error;

  @override
  void dispose() {
    _timer?.cancel();
    for (final c in _ctrls) { c.dispose(); }
    for (final n in _nodes) { n.dispose(); }
    super.dispose();
  }

  String get _code => _ctrls.map((c) => c.text.trim()).join();

  Future<void> _submit() async {
    if (_code.length < 6) {
      setState(() => _error = 'Please enter the 6-digit OTP code.');
      return;
    }
    setState(() { _loading = true; _error = null; });
    try {
      final res = await ApiClient.verifyOtp(widget.email, _code);
      if (res['success'] == true) {
        if (!mounted) return;
        Navigator.of(context).push(
          MaterialPageRoute(builder: (_) => ResetPasswordScreen(email: widget.email, otp: _code)),
        );
      } else {
        setState(() => _error = (res['message'] ?? 'Invalid or expired OTP code.').toString());
      }
    } catch (e) {
      setState(() => _error = ServerConfig.formatError(e, 'Authentication failed.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _resend() async {
    if (_resending || _cooldown > 0) return;
    setState(() { _resending = true; _error = null; });
    try {
      final res = await ApiClient.forgotPassword(widget.email);
      if (res['success'] == true) {
        for (final c in _ctrls) { c.clear(); }
        _nodes[0].requestFocus();
        setState(() => _cooldown = 30);
        _timer?.cancel();
        _timer = Timer.periodic(const Duration(seconds: 1), (t) {
          if (!mounted) { t.cancel(); return; }
          if (_cooldown <= 1) { t.cancel(); setState(() => _cooldown = 0); }
          else { setState(() => _cooldown--); }
        });
      } else {
        setState(() => _error = (res['message'] ?? 'Failed to resend OTP.').toString());
      }
    } finally {
      if (mounted) setState(() => _resending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AuthLayout(
      title: 'Secure MFA Verification',
      subtitle: 'We have dispatched a 6-digit access code to ${widget.email}. Enter it to unlock.',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error != null) _ErrorBanner(_error!),
          const Center(child: MonoFieldLabel('Verification Code (MFA OTP)')),
          const SizedBox(height: 6),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: List.generate(6, (i) {
              return SizedBox(
                width: 46,
                height: 54,
                child: TextField(
                  controller: _ctrls[i],
                  focusNode: _nodes[i],
                  textAlign: TextAlign.center,
                  keyboardType: TextInputType.number,
                  maxLength: 1,
                  style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700, fontFamily: 'monospace'),
                  decoration: const InputDecoration(counterText: '', contentPadding: EdgeInsets.zero),
                  onChanged: (v) {
                    if (_error != null) setState(() => _error = null);
                    if (v.isNotEmpty && i < 5) _nodes[i + 1].requestFocus();
                    if (v.isEmpty && i > 0) _nodes[i - 1].requestFocus();
                  },
                ),
              );
            }),
          ),
          const SizedBox(height: 22),
          ElevatedButton.icon(
            onPressed: _loading ? null : _submit,
            icon: const Icon(Icons.verified_user_outlined, size: 17),
            label: Text(_loading ? 'Validating Token...' : 'Verify Access Code'),
          ),
          const SizedBox(height: 16),
          Center(
            child: TextButton(
              onPressed: (_resending || _cooldown > 0) ? null : _resend,
              child: Text(
                _resending
                    ? 'Sending new OTP...'
                    : _cooldown > 0
                        ? 'Resend OTP in ${_cooldown}s'
                        : "Didn't receive the code? Resend OTP",
                style: const TextStyle(fontSize: 12, fontFamily: 'monospace'),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class ResetPasswordScreen extends StatefulWidget {
  final String email;
  final String otp;
  const ResetPasswordScreen({super.key, required this.email, required this.otp});

  @override
  State<ResetPasswordScreen> createState() => _ResetPasswordScreenState();
}

class _ResetPasswordScreenState extends State<ResetPasswordScreen> {
  final _passCtrl = TextEditingController();
  final _confirmCtrl = TextEditingController();
  bool _showPass = false;
  bool _showConfirm = false;
  bool _loading = false;
  bool _done = false;
  String? _error;

  Future<void> _submit() async {
    if (_passCtrl.text.length < 6) {
      setState(() => _error = 'Password must be at least 6 characters long.');
      return;
    }
    if (_passCtrl.text != _confirmCtrl.text) {
      setState(() => _error = 'Passwords do not match.');
      return;
    }
    setState(() { _loading = true; _error = null; });
    try {
      final res = await ApiClient.resetPassword(widget.email, widget.otp, _passCtrl.text);
      if (res['success'] == true) {
        setState(() => _done = true);
      } else {
        setState(() => _error = (res['message'] ?? 'Failed to reset password.').toString());
      }
    } catch (e) {
      setState(() => _error = ServerConfig.formatError(e, 'Authentication failed.'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_done) {
      return AuthLayout(
        title: 'Password Reset Complete',
        subtitle: 'Your credentials have been securely updated across all Zenvora nodes.',
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Icon(Icons.check_circle_outline, size: 52, color: ZenvoraTheme.emerald),
            const SizedBox(height: 16),
            const Text(
              'Access Restored',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 8),
            const Text(
              'Your new password is now active. You can sign in immediately.',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted),
            ),
            const SizedBox(height: 22),
            ElevatedButton(
              onPressed: () => Navigator.of(context).pushAndRemoveUntil(
                MaterialPageRoute(builder: (_) => const LoginScreen()),
                (_) => false,
              ),
              child: const Text('Sign In with New Password →'),
            ),
          ],
        ),
      );
    }

    final validLen = _passCtrl.text.length >= 6;
    final match = _passCtrl.text.isNotEmpty && _passCtrl.text == _confirmCtrl.text;

    return AuthLayout(
      title: 'Create New Password',
      subtitle: 'Set a strong new password for your account.',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error != null) _ErrorBanner(_error!),
          const MonoFieldLabel('New Password'),
          TextField(
            controller: _passCtrl,
            obscureText: !_showPass,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              hintText: '••••••••',
              suffixIcon: IconButton(
                icon: Icon(_showPass ? Icons.visibility_off : Icons.visibility, size: 18),
                onPressed: () => setState(() => _showPass = !_showPass),
              ),
            ),
          ),
          if (_passCtrl.text.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                validLen ? '✓ Minimum 6 characters met' : 'Must be at least 6 characters',
                style: TextStyle(fontSize: 11, color: validLen ? ZenvoraTheme.emerald : Colors.amber.shade700),
              ),
            ),
          const SizedBox(height: 16),
          const MonoFieldLabel('Confirm New Password'),
          TextField(
            controller: _confirmCtrl,
            obscureText: !_showConfirm,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              hintText: '••••••••',
              suffixIcon: IconButton(
                icon: Icon(_showConfirm ? Icons.visibility_off : Icons.visibility, size: 18),
                onPressed: () => setState(() => _showConfirm = !_showConfirm),
              ),
            ),
          ),
          if (_confirmCtrl.text.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                match ? '✓ Passwords match' : '✕ Passwords do not match',
                style: TextStyle(fontSize: 11, color: match ? ZenvoraTheme.emerald : ZenvoraTheme.rose),
              ),
            ),
          const SizedBox(height: 22),
          ElevatedButton.icon(
            onPressed: (_loading || !validLen || !match) ? null : _submit,
            icon: const Icon(Icons.lock_outline, size: 17),
            label: Text(_loading ? 'Updating Password...' : 'Confirm & Set New Password'),
          ),
        ],
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  final String message;
  const _ErrorBanner(this.message);

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: ZenvoraTheme.rose.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: ZenvoraTheme.rose.withValues(alpha: 0.3)),
      ),
      child: Text(message, style: const TextStyle(color: ZenvoraTheme.rose, fontSize: 13)),
    );
  }
}
