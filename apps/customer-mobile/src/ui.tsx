import { Body, useTheme } from '@trekk/ui-native';
import { fontSize, fontWeight, radius, space, touchTarget } from '@trekk/tokens';
import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, type TextStyle } from 'react-native';

export const text = (k: keyof typeof fontSize, weight: keyof typeof fontWeight = 'regular'): TextStyle => ({
  fontSize: fontSize[k][0], lineHeight: fontSize[k][1], fontWeight: String(fontWeight[weight]) as TextStyle['fontWeight'],
});

/** Scrollable screen body with pull-to-refresh. `footer` stays pinned at the bottom (cart bar, place order). */
export function Page({ children, refreshing, onRefresh, footer }: { children: ReactNode; refreshing?: boolean; onRefresh?: () => void; footer?: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView
        contentContainerStyle={{ padding: space[4], gap: space[4], paddingBottom: space[8] }}
        keyboardShouldPersistTaps="handled"
        refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={colors.primary} /> : undefined}
      >
        {children}
      </ScrollView>
      {footer ? <View style={[styles.footer, { borderColor: colors.border, backgroundColor: colors.surface }]}>{footer}</View> : null}
    </View>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  const { colors } = useTheme();
  return <ActivityIndicator accessibilityLabel={label} color={colors.primary} style={{ marginTop: space[8] }} />;
}

/** A tappable row. `label` is what screen readers announce. */
export function Row({ title, subtitle, right, onPress, label, disabled, children }: {
  title: string; subtitle?: string | null; right?: ReactNode; onPress?: () => void; label?: string; disabled?: boolean; children?: ReactNode;
}) {
  const { colors } = useTheme();
  const content = (
    <>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[text('base', 'semibold'), { color: colors.text }]}>{title}</Text>
        {subtitle ? <Text style={[text('sm'), { color: colors.textMuted }]}>{subtitle}</Text> : null}
        {children}
      </View>
      {right}
    </>
  );
  if (!onPress) return <View style={[styles.row, { borderColor: colors.border, backgroundColor: colors.surface }]}>{content}</View>;
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label ?? title} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.row, { borderColor: colors.border, backgroundColor: pressed ? colors.surfaceSunken : colors.surface, opacity: disabled ? 0.6 : 1 }]}
    >
      {content}
    </Pressable>
  );
}

/** A selectable pill (categories, tips, payment method). */
export function Chip({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      role="radio" aria-checked={selected} accessibilityState={{ checked: selected }} accessibilityLabel={label} onPress={onPress}
      style={[styles.chip, {
        backgroundColor: selected ? colors.primary : colors.surface,
        borderColor: selected ? colors.primaryBorder : colors.borderStrong,
      }]}
    >
      <Text style={[text('sm', 'semibold'), { color: selected ? colors.onPrimary : colors.text }]}>{label}</Text>
    </Pressable>
  );
}

export function ChipRow({ children, label }: { children: ReactNode; label: string }) {
  return <View role="radiogroup" accessibilityLabel={label} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[2] }}>{children}</View>;
}

/** Label on the left, amount on the right (price breakdowns). */
export function Line({ label, value, strong, muted }: { label: string; value: string; strong?: boolean; muted?: boolean }) {
  const { colors } = useTheme();
  const style = [strong ? text('lg', 'bold') : text('base'), { color: muted ? colors.textMuted : colors.text }];
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space[3] }}>
      <Text style={[style, { flex: 1 }]}>{label}</Text>
      <Text style={style}>{value}</Text>
    </View>
  );
}

export function Stepper({ value, onChange, min = 1, max = 99, label }: { value: number; onChange: (v: number) => void; min?: number; max?: number; label: string }) {
  const { colors } = useTheme();
  const btn = (title: string, a11y: string, next: number, disabled: boolean) => (
    <Pressable
      accessibilityRole="button" accessibilityLabel={a11y} disabled={disabled} onPress={() => onChange(next)}
      style={[styles.step, { borderColor: colors.borderStrong, opacity: disabled ? 0.4 : 1 }]}
    >
      <Text style={[text('lg', 'bold'), { color: colors.text }]}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }} accessibilityLabel={`${label}: ${value}`}>
      {btn('−', `Decrease ${label}`, value - 1, value <= min)}
      <Text style={[text('base', 'semibold'), { color: colors.text, minWidth: 24, textAlign: 'center' }]}>{value}</Text>
      {btn('+', `Increase ${label}`, value + 1, value >= max)}
    </View>
  );
}

export function Muted({ children }: { children: ReactNode }) {
  return <Body muted>{children}</Body>;
}

const styles = StyleSheet.create({
  footer: { borderTopWidth: 1, padding: space[4], gap: space[2] },
  row: { flexDirection: 'row', alignItems: 'center', gap: space[3], borderWidth: 1, borderRadius: radius.lg, padding: space[4], minHeight: touchTarget.comfortable },
  chip: { borderWidth: 1, borderRadius: radius.full, paddingHorizontal: space[4], minHeight: 40, justifyContent: 'center' },
  step: { width: 44, height: 44, borderWidth: 1, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center' },
});
