import type { DeliveryStatus, OrderStatus, TrackingStage } from '@trekk/domain';
import {
  DELIVERY_STATUS_STYLE, fontSize, fontWeight, ORDER_STATUS_STYLE, radius, space, touchTarget, TRACKING_STAGE_STYLE,
  type StatusStyle, type Tone,
} from '@trekk/tokens';
import { useState, type ComponentRef, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type PressableProps, type StyleProp,
  type TextInputProps, type TextStyle, type ViewStyle,
} from 'react-native';
import { useTheme } from './theme';

const type = (k: keyof typeof fontSize, weight: keyof typeof fontWeight = 'regular'): TextStyle => ({
  fontSize: fontSize[k][0], lineHeight: fontSize[k][1], fontWeight: String(fontWeight[weight]) as TextStyle['fontWeight'],
});

// ───────────── Text ─────────────

export function Heading({ children, level = 1 }: { children: ReactNode; level?: 1 | 2 }) {
  const { colors } = useTheme();
  return (
    <Text accessibilityRole="header" style={[type(level === 1 ? '2xl' : 'lg', 'bold'), { color: colors.text }]}>
      {children}
    </Text>
  );
}

export function Body({ children, muted, style }: { children: ReactNode; muted?: boolean; style?: StyleProp<TextStyle> }) {
  const { colors } = useTheme();
  return <Text style={[type('base'), { color: muted ? colors.textMuted : colors.text }, style]}>{children}</Text>;
}

// ───────────── Button ─────────────

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonProps extends Omit<PressableProps, 'children' | 'style'> {
  title: string;
  variant?: ButtonVariant;
  loading?: boolean;
  /** Courier screens use the larger target (gloves, one hand, on a bike). */
  size?: 'md' | 'courier';
  style?: StyleProp<ViewStyle>;
}

export function Button({ title, variant = 'primary', loading = false, disabled, size = 'md', style, ...rest }: ButtonProps) {
  const { colors } = useTheme();
  const palette = {
    primary: { bg: colors.primary, bgPressed: colors.primaryHover, fg: colors.onPrimary, border: colors.primaryBorder },
    secondary: { bg: colors.surface, bgPressed: colors.surfaceSunken, fg: colors.text, border: colors.borderStrong },
    ghost: { bg: 'transparent', bgPressed: colors.surfaceSunken, fg: colors.text, border: 'transparent' },
    danger: { bg: colors.tones.danger.solid, bgPressed: colors.tones.danger.solid, fg: colors.tones.danger.onSolid, border: colors.tones.danger.solid },
  }[variant];
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: !!inactive, busy: loading }}
      disabled={inactive}
      style={({ pressed }) => [
        styles.button,
        { minHeight: size === 'courier' ? touchTarget.courier : touchTarget.comfortable },
        { backgroundColor: pressed ? palette.bgPressed : palette.bg, borderColor: palette.border, opacity: inactive ? 0.6 : 1 },
        style,
      ]}
      {...rest}
    >
      {loading && <ActivityIndicator color={palette.fg} />}
      <Text style={[type(size === 'courier' ? 'lg' : 'base', 'semibold'), { color: palette.fg }]}>{title}</Text>
    </Pressable>
  );
}

// ───────────── TextField ─────────────

export interface TextFieldProps extends TextInputProps {
  label: string;
  hint?: string;
  error?: string | null;
  ref?: Ref<ComponentRef<typeof TextInput>>;
}

export function TextField({ label, hint, error, style, onFocus, onBlur, ...rest }: TextFieldProps) {
  const { colors } = useTheme();
  const [focused, setFocused] = useState(false);
  const describedBy = [hint, error].filter(Boolean).join('. ');
  return (
    <View style={styles.field}>
      <Text style={[type('sm', 'medium'), { color: colors.text }]}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        accessibilityHint={describedBy || undefined}
        placeholderTextColor={colors.textMuted}
        onFocus={(e) => { setFocused(true); onFocus?.(e); }}
        onBlur={(e) => { setFocused(false); onBlur?.(e); }}
        style={[
          styles.input,
          type('base'),
          {
            color: colors.text, backgroundColor: colors.surface,
            borderColor: error ? colors.tones.danger.solid : focused ? colors.focusRing : colors.borderStrong,
            borderWidth: focused || error ? 2 : 1,
          },
          style,
        ]}
        {...rest}
      />
      {hint ? <Text style={[type('sm'), { color: colors.textMuted }]}>{hint}</Text> : null}
      {error ? (
        <Text accessibilityLiveRegion="polite" style={[type('sm', 'medium'), { color: colors.tones.danger.onSubtle }]}>{error}</Text>
      ) : null}
    </View>
  );
}

// ───────────── Surfaces and feedback ─────────────

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      {title ? <Heading level={2}>{title}</Heading> : null}
      {children}
    </View>
  );
}

export function Badge({ tone = 'neutral', label }: { tone?: Tone; label: string }) {
  const { colors } = useTheme();
  const t = colors.tones[tone];
  return (
    <View style={[styles.badge, { backgroundColor: t.subtle, borderColor: t.border }]}>
      <Text style={[type('xs', 'semibold'), { color: t.onSubtle }]}>{label}</Text>
    </View>
  );
}

export type StatusBadgeProps =
  | { kind: 'order'; status: OrderStatus }
  | { kind: 'delivery'; status: DeliveryStatus }
  | { kind: 'tracking'; status: TrackingStage };

export function StatusBadge(p: StatusBadgeProps) {
  const s: StatusStyle = p.kind === 'order' ? ORDER_STATUS_STYLE[p.status] : p.kind === 'delivery' ? DELIVERY_STATUS_STYLE[p.status] : TRACKING_STAGE_STYLE[p.status];
  return <Badge tone={s.tone} label={s.label} />;
}

/** Danger/warning are announced assertively by screen readers; others politely. */
export function Alert({ tone = 'info', message }: { tone?: Tone; message: string }) {
  const { colors } = useTheme();
  const t = colors.tones[tone];
  const urgent = tone === 'danger' || tone === 'warning';
  return (
    <View
      accessibilityRole={urgent ? 'alert' : undefined}
      accessibilityLiveRegion={urgent ? 'assertive' : 'polite'}
      style={[styles.alert, { backgroundColor: t.subtle, borderColor: t.border }]}
    >
      <Text style={[type('sm'), { color: t.onSubtle }]}>{message}</Text>
    </View>
  );
}

export function Screen({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={[styles.screen, { backgroundColor: colors.bg }]}>{children}</View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, padding: space[4], gap: space[4] },
  button: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space[2],
    borderRadius: radius.md, borderWidth: 1, paddingHorizontal: space[4],
  },
  field: { gap: space[1.5] },
  input: { minHeight: touchTarget.comfortable, borderRadius: radius.md, paddingHorizontal: space[3] },
  card: { borderRadius: radius.lg, borderWidth: 1, padding: space[5], gap: space[3] },
  badge: { alignSelf: 'flex-start', borderRadius: radius.full, borderWidth: 1, paddingHorizontal: space[2] + space[0.5], paddingVertical: 2 },
  alert: { borderRadius: radius.md, borderWidth: 1, paddingHorizontal: space[4], paddingVertical: space[3] },
});
