/**
 * Athlete dashboard: live BLE metrics, activity pills, and optional mode-switch prompt.
 */
import { type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { DashboardBottomNav } from '../components/DashboardBottomNav';
import { DashboardMetricCard } from '../components/DashboardMetricCard';
import { HistoryModePrompt } from '../components/HistoryModePrompt';
import { useLiveTelemetry } from '../ble/useLiveTelemetry';
import { useModeChangePrompt } from '../modes/useModeChangePrompt';
import { useUsageMode } from '../modes/useUsageMode';
import { USAGE_MODE_LABELS, USAGE_MODES } from '../modes/storage';
import { theme } from '../theme';

function zoneHr(hr: number): string {
  if (hr >= 190) return theme.danger;
  if (hr >= 165) return theme.warning;
  if (hr >= 150) return theme.warning;
  return theme.primary;
}

function zoneSpo2(v: number): string {
  if (v < 92) return theme.danger;
  if (v < 95) return theme.warning;
  return theme.primary;
}

function zoneTempC(t: number): string {
  if (t > 38) return theme.danger;
  if (t >= 37.8) return theme.warning;
  return theme.primary;
}

function batteryHint(status: {
  onCharger: boolean;
  batteryPresent: boolean;
  charging: boolean;
  chargeFull: boolean;
  chargeError: boolean;
  batteryMv: number;
} | null): string | undefined {
  if (!status) return undefined;
  const volts = `${(status.batteryMv / 1000).toFixed(2)} V`;
  if (!status.batteryPresent) return 'no battery detected';
  if (status.chargeError) return `charger fault · ${volts}`;
  if (status.charging) return `charging · ${volts}`;
  if (status.chargeFull) return `fully charged · ${volts}`;
  if (status.onCharger) return `on the charger · ${volts}`;
  return `on battery · ${volts}`;
}

export default function DashboardScreen() {
  const {
    connected,
    streamLive,
    streamError,
    headAccel,
    rotationDps,
    impactG,
    heartRate,
    spO2,
    bodyTempC,
    biteLeft,
    biteRight,
    batteryPercent,
    deviceStatus,
  } = useLiveTelemetry();

  const { usageMode, selectMode } = useUsageMode(streamLive);

  const { suggestion, confirming, confirmModeChange, dismissModeChange } = useModeChangePrompt(
    connected,
    (mode) => void selectMode(mode),
  );

  const statusLabel = streamLive ? 'Live' : connected ? 'Paired' : 'Not paired';
  const statusColor = streamLive || connected ? theme.primary : theme.muted;

  const dash = '—';
  const cards: ReactNode[] = [
    <DashboardMetricCard
      key="temp"
      label="Temperature"
      value={bodyTempC == null ? dash : `${bodyTempC.toFixed(1)} °C`}
      valueColor={bodyTempC == null ? theme.muted : zoneTempC(bodyTempC)}
      icon="thermometer"
    />,
    <DashboardMetricCard
      key="hr"
      label="Heart rate"
      value={heartRate == null ? dash : `${heartRate} bpm`}
      valueColor={heartRate == null ? theme.muted : zoneHr(heartRate)}
      icon="heart-pulse"
    />,
    <DashboardMetricCard
      key="spo2"
      label="Blood oxygen"
      value={spO2 == null ? dash : `${spO2} %`}
      hint="uncalibrated estimate"
      valueColor={spO2 == null ? theme.muted : zoneSpo2(spO2)}
      icon="water-percent"
    />,
    <DashboardMetricCard
      key="biteL"
      label="Bite force, left"
      value={biteLeft == null ? dash : `${biteLeft.toFixed(1)} lbf`}
      icon="tooth"
    />,
    <DashboardMetricCard
      key="biteR"
      label="Bite force, right"
      value={biteRight == null ? dash : `${biteRight.toFixed(1)} lbf`}
      icon="tooth"
    />,
    <DashboardMetricCard
      key="accel"
      label="Acceleration"
      value={headAccel == null ? dash : `${headAccel.toFixed(2)} g`}
      icon="axis-arrow"
    />,
    <DashboardMetricCard
      key="gyro"
      label="Rotation rate"
      value={rotationDps == null ? dash : `${Math.round(rotationDps)} °/s`}
      icon="rotate-orbit"
    />,
    <DashboardMetricCard
      key="impact"
      label="Largest impact shown"
      value={impactG == null ? dash : `${impactG} g`}
      hint="in the last 2 min"
      icon="flash"
    />,
    <DashboardMetricCard
      key="battery"
      label="Battery"
      value={batteryPercent == null ? dash : `${batteryPercent} %`}
      hint={batteryHint(deviceStatus)}
      icon="battery"
    />,
  ];

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <View style={styles.flex}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.header}>
            <View style={styles.avatarWrap}>
              <MaterialCommunityIcons name="account" size={28} color={theme.muted} />
            </View>
            <Text style={styles.name}>John Smith</Text>
            <View style={[styles.btCircle, streamLive && styles.btCircleLive]}>
              <MaterialCommunityIcons
                name="bluetooth"
                size={22}
                color={connected ? theme.primary : theme.infoIcon}
              />
            </View>
          </View>

          <View style={styles.statusCard}>
            <View style={styles.statusCol}>
              <Text style={styles.statusLine}>
                Status: <Text style={[styles.statusValue, { color: statusColor }]}>{statusLabel}</Text>
              </Text>
              <Text style={styles.statusLine}>Sex: Male</Text>
            </View>
            <View style={styles.statusCol}>
              <Text style={styles.statusLine}>Weight: 247 lbs</Text>
              <Text style={styles.statusLine}>Height: 6&apos; 2&quot;</Text>
            </View>
          </View>

          {streamError ? <Text style={styles.streamError}>{streamError}</Text> : null}

          {suggestion ? (
            <HistoryModePrompt
              suggestion={suggestion}
              confirming={confirming}
              onConfirm={() => void confirmModeChange()}
              onDismiss={dismissModeChange}
            />
          ) : null}

          <View style={styles.modeSection}>
            <Text style={styles.modeLabel}>Activity</Text>
            <View style={styles.modeSegment}>
              {USAGE_MODES.map((mode) => {
                const active = usageMode === mode;
                return (
                  <Pressable
                    key={mode}
                    style={[styles.modeBtn, active && styles.modeBtnActive]}
                    onPress={() => void selectMode(mode)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${USAGE_MODE_LABELS[mode]}${active ? ', current' : ''}`}
                  >
                    <Text style={[styles.modeBtnText, active && styles.modeBtnTextActive]}>
                      {USAGE_MODE_LABELS[mode]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.modeHint}>
              Pick this after you pair the mouthguard. If live stats look like a different activity, the app will ask before switching.
            </Text>
          </View>

          <View style={styles.grid}>{cards}</View>

          <View style={styles.devices}>
            <Text style={styles.devicesTitle}>
              Devices on the board
              <Text style={styles.devicesNote}>
                {deviceStatus
                  ? `  ${deviceStatus.devices.filter((device) => device.ok).length} of ${deviceStatus.devices.length} responding`
                  : '  waiting for the device'}
              </Text>
            </Text>
            {deviceStatus?.safeMode ? (
              <Text style={styles.safeMode}>SAFE MODE: sensors are off</Text>
            ) : null}
            {deviceStatus
              ? deviceStatus.devices.map((device) => (
                  <View key={device.name} style={styles.deviceRow}>
                    <View style={[styles.deviceDot, device.ok ? styles.deviceDotOk : styles.deviceDotBad]} />
                    <Text style={styles.deviceName}>{device.name}</Text>
                    <Text style={[styles.deviceState, !device.ok && styles.deviceStateBad]}>
                      {device.ok ? 'responding' : 'no response'}
                    </Text>
                  </View>
                ))
              : null}
          </View>
        </ScrollView>
        <DashboardBottomNav role="athlete" />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: theme.bg },
  flex: { flex: 1 },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
    gap: 12,
  },
  avatarWrap: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.avatarBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: {
    flex: 1,
    fontSize: 20,
    fontWeight: '700',
    color: theme.text,
  },
  btCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btCircleLive: {
    borderWidth: 2,
    borderColor: theme.primary,
  },
  statusCard: {
    flexDirection: 'row',
    backgroundColor: theme.statusCard,
    borderRadius: 20,
    paddingVertical: 16,
    paddingHorizontal: 18,
    marginBottom: 12,
    gap: 12,
  },
  statusCol: {
    flex: 1,
    gap: 6,
  },
  statusLine: {
    fontSize: 13,
    color: theme.muted,
    lineHeight: 18,
  },
  statusValue: {
    fontWeight: '700',
  },
  streamError: {
    fontSize: 13,
    color: theme.danger,
    lineHeight: 18,
    marginBottom: 12,
  },
  modeSection: {
    marginBottom: 16,
  },
  modeLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: theme.muted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  modeHint: {
    fontSize: 12,
    color: theme.muted,
    lineHeight: 17,
    marginTop: 8,
  },
  modeSegment: {
    flexDirection: 'row',
    backgroundColor: theme.statusCard,
    borderRadius: 14,
    padding: 4,
    gap: 4,
  },
  modeBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
  },
  modeBtnActive: {
    backgroundColor: theme.primary,
  },
  modeBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.muted,
  },
  modeBtnTextActive: {
    color: '#fff',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
  },
  devices: {
    marginTop: 16,
    backgroundColor: theme.surface,
    borderRadius: 20,
    padding: 14,
    gap: 8,
  },
  devicesTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: theme.text,
  },
  devicesNote: {
    fontWeight: '400',
    color: theme.muted,
  },
  safeMode: {
    fontSize: 12,
    fontWeight: '700',
    color: theme.danger,
  },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  deviceDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  deviceDotOk: { backgroundColor: theme.primary },
  deviceDotBad: { backgroundColor: theme.danger },
  deviceName: {
    flex: 1,
    fontSize: 13,
    color: theme.text,
  },
  deviceState: {
    fontSize: 12,
    color: theme.muted,
  },
  deviceStateBad: {
    color: theme.danger,
    fontWeight: '700',
  },
});
