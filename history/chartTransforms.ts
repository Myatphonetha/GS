/**
 * Turns saved mouthguard samples into bar-chart series and the activity strip.
 * Time labels are clock times. Charts for one session share one downsampled set of samples.
 */
import type { UsageMode } from '../modes/storage';
import type { ArgonTelemetryRecord } from '../telemetry/types';
import type { ChartPoint } from './chartConfig';

const MAX_POINTS = 36;

function downsample(records: ArgonTelemetryRecord[]): ArgonTelemetryRecord[] {
  if (records.length <= MAX_POINTS) return records;
  const step = Math.ceil(records.length / MAX_POINTS);
  return records.filter((_, i) => i % step === 0 || i === records.length - 1);
}

export function clockLabel(receivedAtMs: number): string {
  const d = new Date(receivedAtMs);
  let hours = d.getHours();
  const minutes = d.getMinutes().toString().padStart(2, '0');
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${hours}:${minutes} ${suffix}`;
}

function toSeries(
  records: ArgonTelemetryRecord[],
  valueFn: (r: ArgonTelemetryRecord) => number,
  criticalFn: (value: number) => boolean,
): ChartPoint[] {
  return records.map((r) => {
    const value = valueFn(r);
    return {
      time: clockLabel(r.receivedAtMs),
      value,
      critical: criticalFn(value),
    };
  });
}

export type SessionCharts = {
  sampled: ArgonTelemetryRecord[];
  heartRate: ChartPoint[];
  spO2: ChartPoint[];
  temperature: ChartPoint[];
  headAccel: ChartPoint[];
  biteForce: ChartPoint[];
};

/** One downsample shared by every chart so the time axis stays aligned. */
export function chartsForRecords(records: ArgonTelemetryRecord[]): SessionCharts {
  const sampled = downsample(records);
  const withSpo2 = sampled.filter((r) => r.spO2 > 0);
  return {
    sampled,
    heartRate: toSeries(sampled, (r) => r.heartRate, (v) => v > 180 || v < 50),
    spO2: toSeries(withSpo2, (r) => r.spO2, (v) => v < 92),
    temperature: toSeries(sampled, (r) => r.bodyTempF, (v) => v > 100.4),
    headAccel: toSeries(sampled, (r) => r.headAcceleration, (v) => v > 80),
    biteForce: toSeries(sampled, (r) => r.biteForce, (v) => (v >= 10 ? v > 220 : v > 1)),
  };
}

export type HistorySession = {
  id: string;
  usageMode: UsageMode;
  startMs: number;
  endMs: number;
  records: ArgonTelemetryRecord[];
};

const SESSION_GAP_MS = 3 * 60 * 1000;

/** Samples stay inside the session that recorded them. A later connect is a new row. */
export function groupIntoSessions(records: ArgonTelemetryRecord[]): HistorySession[] {
  const sorted = [...records].sort((a, b) => a.receivedAtMs - b.receivedAtMs);
  const buckets = new Map<string, ArgonTelemetryRecord[]>();
  let looseKey = '';
  let looseEnd = 0;

  for (const record of sorted) {
    const id = record.sessionId.trim();
    if (id) {
      const list = buckets.get(id) ?? [];
      list.push(record);
      buckets.set(id, list);
      continue;
    }
    if (!looseKey || record.receivedAtMs - looseEnd > SESSION_GAP_MS) {
      looseKey = `open_${record.receivedAtMs}`;
    }
    looseEnd = record.receivedAtMs;
    const list = buckets.get(looseKey) ?? [];
    list.push(record);
    buckets.set(looseKey, list);
  }

  return [...buckets.entries()]
    .map(([id, list]) => {
      const ordered = [...list].sort((a, b) => a.receivedAtMs - b.receivedAtMs);
      return {
        id,
        usageMode: ordered[ordered.length - 1].usageMode ?? 'training',
        startMs: ordered[0].receivedAtMs,
        endMs: ordered[ordered.length - 1].receivedAtMs,
        records: ordered,
      };
    })
    .sort((a, b) => b.startMs - a.startMs);
}

export function countByUsageMode(records: ArgonTelemetryRecord[]): Record<string, number> {
  const counts: Record<string, number> = { training: 0, game: 0, sleep: 0 };
  for (const r of records) {
    const m = r.usageMode ?? 'training';
    counts[m] = (counts[m] ?? 0) + 1;
  }
  return counts;
}

export type ActivitySegment = {
  mode: UsageMode;
  flex: number;
};

export function recordsToActivitySegments(records: ArgonTelemetryRecord[]): ActivitySegment[] {
  if (records.length === 0) return [];
  if (records.length === 1) {
    return [{ mode: records[0].usageMode ?? 'training', flex: 1 }];
  }

  const sessionStart = records[0].receivedAtMs;
  const sessionEnd = records[records.length - 1].receivedAtMs;
  const totalMs = Math.max(sessionEnd - sessionStart, 1);

  const raw: { mode: UsageMode; durationMs: number }[] = [];
  let currentMode = records[0].usageMode ?? 'training';
  let segStart = records[0].receivedAtMs;

  for (let i = 1; i < records.length; i++) {
    const mode = records[i].usageMode ?? 'training';
    if (mode !== currentMode) {
      raw.push({ mode: currentMode, durationMs: Math.max(records[i - 1].receivedAtMs - segStart, 1) });
      currentMode = mode;
      segStart = records[i].receivedAtMs;
    }
  }
  raw.push({ mode: currentMode, durationMs: Math.max(sessionEnd - segStart, 1) });

  return raw.map((s) => ({
    mode: s.mode,
    flex: s.durationMs / totalMs,
  }));
}
