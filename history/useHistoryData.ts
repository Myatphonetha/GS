/**
 * Loads History charts: fetch local + cloud samples, map them to bars,
 * and optionally show a "switch mode?" prompt.
 */
import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { confirmModeChange } from '../modes/confirmChange';
import { getUsageMode } from '../modes/storage';
import {
  analyzeHistoryForModeSuggestion,
  type HistoryModeSuggestion,
} from '../modes/suggestChange';
import { fetchRecentAccountTelemetry, syncLocalOutboxToSupabase } from '../telemetry/historyRepository';
import { chartStats, countCritical } from './chartConfig';
import {
  chartsForRecords,
  clockLabel,
  countByUsageMode,
  groupIntoSessions,
  recordsToActivitySegments,
  type HistorySession,
} from './chartTransforms';

export function useHistoryData() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncedCount, setSyncedCount] = useState(0);
  const [sessions, setSessions] = useState<HistorySession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSessionId;
  const [loadError, setLoadError] = useState<string | null>(null);

  const [modeSuggestion, setModeSuggestion] = useState<HistoryModeSuggestion | null>(null);
  const [modePromptDismissed, setModePromptDismissed] = useState(false);
  const [confirmingMode, setConfirmingMode] = useState(false);

  const loadHistory = useCallback(async (skipModePrompt = false) => {
    setRefreshing(true);
    setLoadError(null);
    try {
      const { records, error } = await fetchRecentAccountTelemetry();
      const nextSessions = groupIntoSessions(records);
      setSessions(nextSessions);
      setSelectedSessionId((current) => {
        if (current && nextSessions.some((session) => session.id === current)) return current;
        return nextSessions[0]?.id ?? null;
      });

      if (error) {
        setLoadError(error);
      }

      const keptId = selectedSessionIdRef.current;
      const selected =
        nextSessions.find((session) => session.id === keptId) ?? nextSessions[0];
      if (!skipModePrompt && !modePromptDismissed && selected && selected.records.length > 0) {
        const currentMode = await getUsageMode();
        setModeSuggestion(analyzeHistoryForModeSuggestion(selected.records, currentMode));
      } else if (skipModePrompt) {
        setModeSuggestion(null);
      }

      void syncLocalOutboxToSupabase()
        .then((uploaded) => setSyncedCount(uploaded))
        .catch(() => {});

      if (__DEV__ && records.length > 0) {
        console.log(`[history] ${records.length} samples in ${nextSessions.length} sessions`);
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
      setModeSuggestion(null);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [modePromptDismissed]);

  const handleConfirmModeSwitch = useCallback(async () => {
    if (!modeSuggestion) return;
    setConfirmingMode(true);
    try {
      await confirmModeChange(modeSuggestion);
      setModeSuggestion(null);
      await loadHistory(true);
    } finally {
      setConfirmingMode(false);
    }
  }, [loadHistory, modeSuggestion]);

  const handleDismissModePrompt = useCallback(() => {
    setModePromptDismissed(true);
    setModeSuggestion(null);
  }, []);

  useFocusEffect(
    useCallback(() => {
      setModePromptDismissed(false);
      void loadHistory();
    }, [loadHistory]),
  );

  const selected = sessions.find((session) => session.id === selectedSessionId) ?? null;
  const charts = chartsForRecords(selected?.records ?? []);
  const modeCounts = countByUsageMode(selected?.records ?? []);
  const activitySegments = recordsToActivitySegments(selected?.records ?? []);
  const heartRateData = charts.heartRate;
  const spO2Data = charts.spO2;
  const temperatureData = charts.temperature;
  const headAccelData = charts.headAccel;
  const biteForceData = charts.biteForce;

  const hrStats = chartStats(heartRateData);
  const spO2Stats = chartStats(spO2Data);
  const maxHeadAccel =
    headAccelData.length > 0
      ? Math.round(Math.max(...headAccelData.map((d) => d.value)))
      : 0;

  const criticalCount = countCritical(
    heartRateData,
    spO2Data,
    temperatureData,
    headAccelData,
    biteForceData,
  );

  const empty = !loading && sessions.length === 0;

  return {
    loading,
    refreshing,
    syncedCount,
    sessions,
    selectedSessionId,
    setSelectedSessionId,
    selected,
    sampleCount: selected?.records.length ?? 0,
    loadError,
    modeCounts,
    activitySegments,
    timelineStart: selected ? clockLabel(selected.startMs) : '',
    timelineEnd: selected ? clockLabel(selected.endMs) : '',
    heartRateData,
    spO2Data,
    temperatureData,
    headAccelData,
    biteForceData,
    modeSuggestion,
    confirmingMode,
    loadHistory,
    handleConfirmModeSwitch,
    handleDismissModePrompt,
    setModePromptDismissed,
    hrStats,
    spO2Stats,
    maxHeadAccel,
    criticalCount,
    empty,
  };
}
