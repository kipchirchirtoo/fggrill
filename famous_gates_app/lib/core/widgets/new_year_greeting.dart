import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

/// Seasonal New Year greeting, shown after every successful login.
///
/// Usage, in the login success handler, just before going to the home screen:
///
///   NewYearGreeting.show(context, userName: name, now: serverTime);
///
/// It floats over the next screen and never blocks it: only the banner itself
/// takes a tap (to close it). Outside the season it does nothing.
class NewYearGreeting {
  NewYearGreeting._();

  // ---- Settings -----------------------------------------------------------
  static const int lastDayOfJanuary = 3; // shows 1 Jan to 3 Jan, inclusive
  static const Duration duration = Duration(seconds: 6);
  static const Color brandGreen = Color(0xFF1F6B3A);
  static const Color gold = Color(0xFFF2C14E);
  // -------------------------------------------------------------------------

  static OverlayEntry? _entry;

  static bool isInSeason(DateTime date) =>
      date.month == DateTime.january && date.day <= lastDayOfJanuary;

  /// Pass [now] from the server if the login response has it, because branch
  /// PCs can have a wrong clock. Falls back to the device clock.
  static void show(BuildContext context, {String? userName, DateTime? now}) {
    // Nairobi is UTC+3 all year.
    final date = (now ?? DateTime.now()).toUtc().add(const Duration(hours: 3));
    if (!isInSeason(date)) return;

    // A decoration must never break a login.
    try {
      final overlay = Overlay.of(context, rootOverlay: true);
      _close();
      final entry = OverlayEntry(
        builder: (_) => _GreetingLayer(
          year: date.year,
          userName: userName?.trim() ?? '',
          onDone: _close,
        ),
      );
      _entry = entry;
      overlay.insert(entry);
    } catch (e) {
      debugPrint('New Year greeting skipped: $e');
    }
  }

  static void _close() {
    final entry = _entry;
    _entry = null;
    entry?.remove();
  }
}

class _GreetingLayer extends StatefulWidget {
  const _GreetingLayer({
    required this.year,
    required this.userName,
    required this.onDone,
  });

  final int year;
  final String userName;
  final VoidCallback onDone;

  @override
  State<_GreetingLayer> createState() => _GreetingLayerState();
}

class _GreetingLayerState extends State<_GreetingLayer>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  late final Animation<double> _opacity;
  late final List<_Confetti> _confetti;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    final random = math.Random();
    // 60 pieces keeps it light on the older branch PCs.
    _confetti = List.generate(60, (_) => _Confetti(random));
    _controller = AnimationController(
      vsync: this,
      duration: NewYearGreeting.duration,
    )..forward();
    _opacity = TweenSequence<double>([
      TweenSequenceItem(tween: Tween(begin: 0.0, end: 1.0), weight: 8),
      TweenSequenceItem(tween: ConstantTween(1.0), weight: 80),
      TweenSequenceItem(tween: Tween(begin: 1.0, end: 0.0), weight: 12),
    ]).animate(_controller);
    _timer = Timer(NewYearGreeting.duration, widget.onDone);
  }

  @override
  void dispose() {
    _timer?.cancel();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return FadeTransition(
      opacity: _opacity,
      child: Stack(
        children: [
          Positioned.fill(
            child: IgnorePointer(
              child: RepaintBoundary(
                child: CustomPaint(
                  painter: _DecorationPainter(_controller, _confetti),
                ),
              ),
            ),
          ),
          SafeArea(
            child: Align(
              alignment: Alignment.topCenter,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 64, 16, 16),
                child: _banner(),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _banner() {
    final name = widget.userName;
    return Material(
      color: NewYearGreeting.brandGreen,
      elevation: 10,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: const BorderSide(color: Colors.white, width: 3),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: widget.onDone,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  'HAPPY NEW YEAR ${widget.year}',
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: NewYearGreeting.gold,
                    fontSize: 28,
                    fontWeight: FontWeight.w800,
                    letterSpacing: 1,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  name.isEmpty ? 'Welcome back!' : 'Welcome back, $name!',
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Colors.white, fontSize: 18),
                ),
                const SizedBox(height: 4),
                const Text(
                  'From Famous Gates Hotels & Restaurants',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: Colors.white70, fontSize: 14),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

const List<Color> _partyColors = [
  NewYearGreeting.gold,
  Color(0xFFE4572E),
  Color(0xFF4CAF6D),
  Color(0xFF3A86C8),
  Color(0xFFFFFFFF),
];

class _Confetti {
  _Confetti(math.Random r)
      : x = r.nextDouble(),
        startY = -r.nextDouble() * 0.8,
        speed = 1.2 + r.nextDouble() * 0.9,
        sway = 8 + r.nextDouble() * 18,
        phase = r.nextDouble() * math.pi * 2,
        spin = 4 + r.nextDouble() * 10,
        size = 6 + r.nextDouble() * 6,
        color = _partyColors[r.nextInt(_partyColors.length)];

  final double x, startY, speed, sway, phase, spin, size;
  final Color color;
}

class _DecorationPainter extends CustomPainter {
  _DecorationPainter(this.progress, this.confetti) : super(repaint: progress);

  final Animation<double> progress;
  final List<_Confetti> confetti;

  @override
  void paint(Canvas canvas, Size size) {
    _paintBunting(canvas, size);
    final t = progress.value;
    final paint = Paint();
    for (final c in confetti) {
      final y = (c.startY + t * c.speed) * size.height;
      if (y < -20 || y > size.height + 20) continue;
      final x = c.x * size.width + math.sin(c.phase + t * 12) * c.sway;
      canvas.save();
      canvas.translate(x, y);
      canvas.rotate(c.phase + t * c.spin);
      paint.color = c.color;
      canvas.drawRect(
        Rect.fromCenter(
          center: Offset.zero,
          width: c.size,
          height: c.size * 0.55,
        ),
        paint,
      );
      canvas.restore();
    }
  }

  /// A string of party flags across the top of the screen.
  void _paintBunting(Canvas canvas, Size size) {
    const flagWidth = 30.0;
    final count = math.max(1, (size.width / flagWidth).floor());
    final step = size.width / count;
    double ropeY(double x) =>
        6 + 20 * math.sin((x / size.width) * math.pi * 3).abs();

    final rope = Path()..moveTo(0, ropeY(0));
    for (double x = 6; x <= size.width; x += 6) {
      rope.lineTo(x, ropeY(x));
    }
    canvas.drawPath(
      rope,
      Paint()
        ..color = NewYearGreeting.brandGreen
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2,
    );

    for (var i = 0; i < count; i++) {
      final left = i * step + 2;
      final right = (i + 1) * step - 2;
      final middle = (left + right) / 2;
      final flag = Path()
        ..moveTo(left, ropeY(left))
        ..lineTo(right, ropeY(right))
        ..lineTo(middle, ropeY(middle) + 26)
        ..close();
      canvas.drawPath(
        flag,
        Paint()..color = _partyColors[i % _partyColors.length],
      );
    }
  }

  @override
  bool shouldRepaint(_DecorationPainter oldDelegate) =>
      oldDelegate.confetti != confetti;
}
