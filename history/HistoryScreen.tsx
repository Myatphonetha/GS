/**
 * Performance History UI. Data loading lives in useHistoryData.ts
 * so this file is mostly layout: range chips, charts, mode prompt.
 */
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { DashboardBottomNav } from '../components/DashboardBottomNav';
import { HistoryBarChart } from '../components/HistoryBarChart';
import { HistoryChartCard } from '../components/HistoryChartCard';
import { HistoryActivityStrip } from '../components/HistoryActivityStrip';
import { HistoryModePrompt } from '../components/HistoryModePrompt';
import { USAGE_MODE_LABELS } from '../modes/storage';
import { theme } from '../theme';
import { clockLabel } from './chartTransforms';
import { useHistoryData } from './useHistoryData';

const TEMP_ORANGE = '#F4A261';
const HEAD_ORANGE = '#FFA726';

export default function HistoryScreen() {
  const {
    loading,
    refreshing,
    syncedCount,
    sessions,
    selectedSessionId,
    setSelectedSessionId,
    timelineStart,
    sampleCount,
    loadError,
    modeCounts,
    activitySegments,
    timelineEnd,
    heartRateData,
    spO2Data,
    temperatureData,
    headAccelData,
    biteForceData,
    modeSuggestion,
    confirmingMode,
    handleConfirmModeSwitch,
    handleDismissModePrompt,
    hrStats,
    spO2Stats,
    maxHeadAccel,
    criticalCount,
    empty,
  } = useHistoryData();

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <View style={styles.flex}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.header}>
            <Pressable style={styles.backBtn} onPress={() => router.replace('/dashboard')}>
              <MaterialCommunityIcons name="arrow-left" size={20} color={theme.muted} />
            </Pressable>
            <View style={styles.headerText}>
              <Text style={styles.title}>Performance History</Text>
              <Text style={styles.subtitle}>One finished session at a time</Text>
            </View>
            {criticalCount > 0 && (
              <View style={styles.alertBadge}>
                <MaterialCommunityIcons name="alert" size={14} color={theme.danger} />
                <Text style={styles.alertText}>
                  {criticalCount} Alert{criticalCount === 1 ? '' : 's'}
                </Text>
              </View>
            )}
          </View>

          {sessions.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.sessionRow}
            >
              {sessions.map((session) => {
                const active = session.id === selectedSessionId;
                return (
                  <Pressable
                    key={session.id}
                    style={[styles.rangeBtn, active && styles.rangeBtnActive]}
                    onPress={() => setSelectedSessionId(session.id)}
                  >
                    <Text style={[styles.rangeText, active && styles.rangeTextActive]}>
                      {USAGE_MODE_LABELS[session.usageMode]}
                    </Text>
                    <Text style={[styles.sessionTime, active && styles.rangeTextActive]}>
                      {clockLabel(session.startMs)}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {loading && empty ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={theme.primary} />
              <Text style={styles.loadingText}>Loading sessions…</Text>
            </View>
          ) : null}

          {refreshing && !empty ? <Text style={styles.metaText}>Updating sessions…</Text> : null}

          {loadError ? <Text style={styles.warnText}>{loadError}</Text> : null}

          {modeSuggestion ? (
            <HistoryModePrompt
              suggestion={modeSuggestion}
              confirming={confirmingMode}
              onConfirm={() => void handleConfirmModeSwitch()}
              onDismiss={handleDismissModePrompt}
            />
          ) : null}

          {syncedCount > 0 ? (
            <Text style={styles.metaText}>Synced {syncedCount} sample(s) from this device to the cloud.</Text>
          ) : null}

          {empty ? (
            <View style={styles.emptyBox}>
              <Text style={styles.emptyTitle}>No samples yet</Text>
              <Text style={styles.emptyBody}>
                Open the dashboard, stay connected long enough for a few readings, then leave that screen. History lists that visit here.
              </Text>
            </View>
          ) : null}

          {!empty ? (
            <>
              <HistoryActivityStrip
                segments={activitySegments}
                counts={modeCounts}
                startTimeLabel={timelineStart}
                endTimeLabel={timelineEnd}
              />

              <HistoryChartCard
                title="Heart Rate"
                subtitle={`Avg: ${hrStats.avg} BPM • Min: ${hrStats.min} • Max: ${hrStats.max}`}
              >
                <HistoryBarChart
                  data={heartRateData}
                  yMin={Math.min(50, hrStats.min - 10)}
                  yMax={Math.max(200, hrStats.max + 10)}
                  threshold={180}
                  barColor={theme.primary}
                />
              </HistoryChartCard>

              <HistoryChartCard
                title="Blood Oxygen (SpO2)"
                subtitle={
                  spO2Data.length === 0
                    ? 'This mouthguard does not send SpO2'
                    : `Avg: ${spO2Stats.avg}%`
                }
              >
                <HistoryBarChart
                  data={spO2Data}
                  yMin={85}
                  yMax={100}
                  threshold={92}
                  barColor={theme.primary}
                  yTicks={[85, 89, 93, 100]}
                />
              </HistoryChartCard>

              <HistoryChartCard title="Body Temperature" subtitle="°F" trendColor={TEMP_ORANGE}>
                <HistoryBarChart
                  data={temperatureData}
                  yMin={97}
                  yMax={103}
                  threshold={100.4}
                  barColor={TEMP_ORANGE}
                  yTicks={[97, 99, 101, 103]}
                />
              </HistoryChartCard>

              <HistoryChartCard
                title="Head Acceleration Events"
                subtitle={`Max Impact: ${maxHeadAccel}g`}
                badge={
                  maxHeadAccel > 80
                    ? { label: 'High Risk', color: theme.danger, bg: 'rgba(217, 83, 79, 0.12)' }
                    : undefined
                }
                trendColor={HEAD_ORANGE}
              >
                <HistoryBarChart
                  data={headAccelData}
                  yMin={0}
                  yMax={120}
                  threshold={80}
                  barColor={HEAD_ORANGE}
                  yTicks={[0, 30, 60, 90, 120]}
                />
              </HistoryChartCard>

              <HistoryChartCard title="Bite Force" subtitle="Newtons (N)">
                <HistoryBarChart
                  data={biteForceData}
                  yMin={130}
                  yMax={260}
                  threshold={220}
                  barColor={theme.primary}
                  yTicks={[130, 173, 217, 260]}
                />
              </HistoryChartCard>

              <Text style={styles.metaText}>
                {sampleCount} sample(s) from {timelineStart} to {timelineEnd}
              </Text>
            </>
          ) : null}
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
  content: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 16,
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: theme.statusCard,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerText: { flex: 1 },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: theme.text,
  },
  subtitle: {
    fontSize: 12,
    color: theme.muted,
    marginTop: 2,
  },
  alertBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(217, 83, 79, 0.12)',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    maxWidth: 100,
  },
  alertText: {
    fontSize: 11,
    fontWeight: '600',
    color: theme.danger,
  },
  sessionRow: {
    gap: 8,
    marginBottom: 16,
    paddingRight: 8,
  },
  rangeBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    alignItems: 'center',
  },
  rangeBtnActive: {
    backgroundColor: theme.primary,
    borderColor: theme.primary,
  },
  rangeText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.muted,
  },
  rangeTextActive: {
    color: '#fff',
  },
  sessionTime: {
    fontSize: 11,
    color: theme.muted,
    marginTop: 2,
  },
  loadingBox: {
    alignItems: 'center',
    paddingVertical: 32,
    gap: 12,
  },
  loadingText: { fontSize: 14, color: theme.muted },
  warnText: {
    fontSize: 13,
    color: theme.warning,
    marginBottom: 12,
    lineHeight: 18,
  },
  metaText: {
    fontSize: 12,
    color: theme.muted,
    textAlign: 'center',
    marginBottom: 8,
  },
  emptyBox: {
    backgroundColor: theme.surface,
    borderRadius: 20,
    padding: 20,
    marginTop: 8,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: theme.text,
    marginBottom: 8,
  },
  emptyBody: {
    fontSize: 13,
    color: theme.muted,
    lineHeight: 20,
  },
});
