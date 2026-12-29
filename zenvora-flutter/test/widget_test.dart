import 'package:flutter_test/flutter_test.dart';
import 'package:zenvora_app/main.dart';

void main() {
  testWidgets('ZenvoraApp renders smoke test', (WidgetTester tester) async {
    await tester.pumpWidget(const ZenvoraApp());
    expect(find.byType(ZenvoraApp), findsOneWidget);
  });
}
