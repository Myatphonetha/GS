/**
 * Smart Mouthguard Bluetooth protocol.
 *
 * Matches the Zephyr mouthguard app on USF-SHIELD-Lab/smart-mouthguard
 * branch zephyr-firmware. The board advertises as "Smart Mouthguard" and
 * sends four binary packets. Heart rate and temperature are about once a
 * second. Motion and bite force are about 10 times a second.
 * This file is the only place that knows the UUIDs and how those bytes
 * turn into numbers.
 *
 * How a reading gets to the screen:
 *   1. Onboarding scans nearby devices and keeps the one named Smart Mouthguard.
 *      Service UUIDs are not required for that match.
 *   2. stream.ts connects, asks for a larger packet size, and subscribes.
 *   3. Each update arrives as base64. bytes.ts turns that into raw bytes.
 *   4. decodePacket() below reads one packet (heart, temperature, motion, or bite).
 *   5. stream.ts remembers the latest value of each sensor and hands the
 *      dashboard one combined reading.
 *   6. About every 2 seconds the dashboard saves readingToLine() so History
 *      can load it later with parseStoredLine().
 */
import type { Device } from 'react-native-ble-plx';

export const MOUTHGUARD_NAME = 'Smart Mouthguard';

/** True when the advertisement name is exactly "Smart Mouthguard". */
export function isMouthguardDevice(device: Device): boolean {
  const target = MOUTHGUARD_NAME.toLowerCase();
  const name = (device.name ?? '').trim().toLowerCase();
  const localName = (device.localName ?? '').trim().toLowerCase();
  return name === target || localName === target;
}

/** GATT ids from GS/GS.ino. Temperature uses indicate; the other three use notify. */
export const MOUTHGUARD_CHANNELS = [
  {
    kind: 'heart',
    service: 'a329162e-bf3d-4f73-9a1a-bb8ccfe142e7',
    characteristic: '0a21fc6f-6edb-4086-9460-0eccb35150fb',
  },
  {
    kind: 'temperature',
    service: 'd2a95330-d754-4a5b-bb74-b1b09bef98f5',
    characteristic: '6896072b-24ce-4982-ac6a-899fa7183069',
  },
  {
    kind: 'motion',
    service: '5f07ce79-170a-4c45-b8ca-eae29004e45f',
    characteristic: 'd2e9a9c2-a94b-42cb-b11d-b76549e7a164',
  },
  {
    kind: 'bite',
    service: '56f38df0-e65b-4190-a3da-9f941c9d1763',
    characteristic: 'f86a2066-5203-4bed-b090-ac0b89e68d81',
  },
] as const;

export type PacketKind = (typeof MOUTHGUARD_CHANNELS)[number]['kind'];

/** One combined reading. Null means that sensor has not reported yet. */
export type MouthguardReading = {
  /** millis() on the chip since it booted. */
  millis: number;
  activeMinutes: number;
  /** Length of the ±16 g acceleration vector, in g. About 1 at rest. */
  headAcceleration: number | null;
  /** Length of the gyroscope vector, in degrees per second. */
  rotationDps: number | null;
  /** Length of the high-g peak vector in this packet, in g. */
  highG: number | null;
  /** Beats per minute. Null when that sensor is not attached or has not reported. */
  heartRate: number | null;
  /** Percent. Null when the heart packet says 0, which means no reading. */
  spO2: number | null;
  /** Degrees Celsius from the chip's Celsius × 100. */
  bodyTempC: number | null;
  /** Degrees Fahrenheit, converted from bodyTempC. */
  bodyTempF: number | null;
  /** Left bite, pounds-force. The chip sends force × 100. */
  biteLeft: number | null;
  /** Right bite, pounds-force. */
  biteRight: number | null;
  /** Larger of the two bite readings. Kept for history and activity detection. */
  biteForce: number | null;
  /** Standard Battery Service percent. Null until that characteristic is read. */
  batteryPercent: number | null;
  /** Diagnostics characteristic. Null on firmware that does not expose it. */
  deviceStatus: DeviceStatus | null;
  /** True after the heart packet has arrived. Other sensors fill in as they report. */
  ready: boolean;
  /** Comma line saved for History. Same columns as older samples. */
  raw: string;
};

export type BoardDevice = {
  name: string;
  ok: boolean;
};

/** Which chips answered, plus charger and battery, from the diagnostics value. */
export type DeviceStatus = {
  onCharger: boolean;
  safeMode: boolean;
  batteryPresent: boolean;
  charging: boolean;
  chargeFull: boolean;
  chargeError: boolean;
  batteryMv: number;
  devices: BoardDevice[];
};

export type PacketUpdate = {
  millis?: number;
  /** Beats per minute, or null when the packet says 0 (no contact). */
  heartRate?: number | null;
  /** Percent, or null when the packet says 0 (no reading). */
  spO2?: number | null;
  bodyTempC?: number;
  bodyTempF?: number;
  headAcceleration?: number;
  rotationDps?: number;
  highG?: number;
  biteLeft?: number;
  biteRight?: number;
  biteForce?: number;
};

const GRAVITY = 9.80665;
/** Same scales as tools/smgview/protocol.py on the zephyr-firmware branch. */
const ACCEL16_COUNTS_PER_G = GRAVITY * 100;
const ACCEL200_COUNTS_PER_G = 81.92;
const GYRO_DPS_PER_COUNT = 0.1;

const DIAG_DEVICES: { bit: number; name: string }[] = [
  { bit: 0, name: 'ICM-20948, left' },
  { bit: 1, name: 'ICM-20948, right' },
  { bit: 6, name: 'Magnetometer, left' },
  { bit: 7, name: 'Magnetometer, right' },
  { bit: 2, name: 'ADXL375, left' },
  { bit: 3, name: 'ADXL375, right' },
  { bit: 4, name: 'ADS1015, left' },
  { bit: 5, name: 'ADS1015, right' },
  { bit: 8, name: 'MAX30102' },
  { bit: 9, name: 'W25Q64JW flash' },
];

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function vectorLength(x: number, y: number, z: number, scale: number): number {
  return Math.hypot(x * scale, y * scale, z * scale);
}

/**
 * Read one packet. Returns null when the byte length is short
 * (usually because the phone's BLE packet size is still 20 bytes).
 *
 * Layout matches the packed structs on the chip. The nRF52840 is little-endian.
 *
 * heart (6 bytes):        uint8 bpm, uint32 millis, uint8 spo2
 *                         A 5-byte packet is the older layout and still loads.
 *                         bpm 0 and spo2 0 mean no reading.
 * temperature (6 bytes):  int16 Celsius×100, uint32 millis
 * motion (32 bytes):      int16 gyro[3] at 0.1 °/s, accel16[3] at m/s²×100,
 *                         accel200[3] at 81.92 counts/g, mag[3],
 *                         uint16 biteL, uint16 biteR, uint32 millis
 *                         The first 18 bytes are enough for rotation, acceleration,
 *                         and the high-g peak.
 * bite (8 bytes):         int16 left×100 lbf, int16 right×100 lbf, uint32 millis
 */
export function decodePacket(kind: PacketKind, bytes: Uint8Array): PacketUpdate | null {
  const view = viewOf(bytes);

  if (kind === 'heart') {
    if (bytes.length < 5) return null;
    const bpm = view.getUint8(0);
    const update: PacketUpdate = {
      heartRate: bpm === 0 ? null : bpm,
      millis: view.getUint32(1, true),
    };
    if (bytes.length >= 6) {
      const spo2 = view.getUint8(5);
      update.spO2 = spo2 === 0 ? null : spo2;
    }
    return update;
  }

  if (kind === 'temperature') {
    if (bytes.length < 6) return null;
    const celsius = view.getInt16(0, true) / 100;
    return {
      bodyTempC: round1(celsius),
      bodyTempF: round1((celsius * 9) / 5 + 32),
      millis: view.getUint32(2, true),
    };
  }

  if (kind === 'bite') {
    if (bytes.length < 8) return null;
    const left = round1(view.getInt16(0, true) / 100);
    const right = round1(view.getInt16(2, true) / 100);
    return {
      biteLeft: left,
      biteRight: right,
      biteForce: round2(Math.max(left, right)),
      millis: view.getUint32(4, true),
    };
  }

  if (bytes.length < 18) return null;
  const update: PacketUpdate = {
    rotationDps: round1(
      vectorLength(view.getInt16(0, true), view.getInt16(2, true), view.getInt16(4, true), GYRO_DPS_PER_COUNT),
    ),
    headAcceleration: round2(
      vectorLength(
        view.getInt16(6, true),
        view.getInt16(8, true),
        view.getInt16(10, true),
        1 / ACCEL16_COUNTS_PER_G,
      ),
    ),
    highG: round2(
      vectorLength(
        view.getInt16(12, true),
        view.getInt16(14, true),
        view.getInt16(16, true),
        1 / ACCEL200_COUNTS_PER_G,
      ),
    ),
  };
  if (bytes.length >= 32) update.millis = view.getUint32(28, true);
  return update;
}

/** One byte from the standard Battery Service. */
export function decodeBatteryPercent(bytes: Uint8Array): number | null {
  if (bytes.length < 1) return null;
  const percent = bytes[0];
  if (percent > 100) return null;
  return percent;
}

/** 10-byte diagnostics value. Returns null when the firmware does not send version 1. */
export function decodeDeviceStatus(bytes: Uint8Array): DeviceStatus | null {
  if (bytes.length < 10) return null;
  const view = viewOf(bytes);
  if (view.getUint8(0) !== 1) return null;
  const flags = view.getUint8(1);
  const ok = view.getUint16(2, true);
  return {
    onCharger: (flags & 1) !== 0,
    safeMode: (flags & 2) !== 0,
    batteryPresent: (flags & 8) !== 0,
    charging: (flags & 16) !== 0,
    chargeFull: (flags & 32) !== 0,
    chargeError: (flags & 64) !== 0,
    batteryMv: view.getUint16(4, true),
    devices: DIAG_DEVICES.map((device) => ({
      name: device.name,
      ok: (ok & (1 << device.bit)) !== 0,
    })),
  };
}

export function readingToLine(reading: {
  millis: number;
  activeMinutes: number;
  headAcceleration: number | null;
  heartRate: number | null;
  spO2: number | null;
  bodyTempF: number | null;
  biteForce: number | null;
}): string {
  return [
    reading.millis,
    reading.activeMinutes,
    reading.headAcceleration ?? 0,
    reading.heartRate ?? 0,
    reading.spO2 ?? 0,
    reading.bodyTempF ?? 0,
    reading.biteForce ?? 0,
  ].join(',');
}

export type StoredMetrics = {
  millis: number;
  activeMinutes: number;
  headAcceleration: number;
  heartRate: number;
  spO2: number;
  bodyTempF: number;
  biteForce: number;
};

/**
 * Read a saved comma line back into numbers.
 * Columns: millis, active_minutes, head_g, heart_rate, spo2, temp_f, bite
 * SpO2 is 0 when this mouthguard firmware recorded the line.
 * A 3-number line is an older fallback and still loads.
 */
export function parseStoredLine(text: string): StoredMetrics | null {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!line) return null;
  const parts = line.split(',').map((s) => s.trim());

  if (parts.length >= 7) {
    const millis = parseInt(parts[0], 10);
    const activeMinutes = parseInt(parts[1], 10);
    const headAcceleration = parseFloat(parts[2]);
    const heartRate = parseInt(parts[3], 10);
    const spO2 = parseInt(parts[4], 10);
    const bodyTempF = parseFloat(parts[5]);
    const biteForce = parseFloat(parts[6]);
    if (
      Number.isNaN(millis) ||
      Number.isNaN(activeMinutes) ||
      Number.isNaN(headAcceleration) ||
      Number.isNaN(heartRate) ||
      Number.isNaN(spO2) ||
      Number.isNaN(bodyTempF) ||
      Number.isNaN(biteForce)
    ) {
      return null;
    }
    return { millis, activeMinutes, headAcceleration, heartRate, spO2, bodyTempF, biteForce };
  }

  if (parts.length >= 3) {
    const millis = parseInt(parts[0], 10);
    const v1 = parseFloat(parts[1]);
    const v2 = parseFloat(parts[2]);
    if (Number.isNaN(millis) || Number.isNaN(v1) || Number.isNaN(v2)) return null;
    return {
      millis,
      activeMinutes: Math.max(0, Math.floor(millis / 60000)),
      headAcceleration: v1,
      heartRate: v2,
      spO2: 96,
      bodyTempF: 98.6,
      biteForce: 150,
    };
  }

  return null;
}
