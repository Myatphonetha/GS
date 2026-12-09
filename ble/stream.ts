/**
 * Open the mouthguard link and turn the four sensor packets into one reading.
 *
 * Called by: app/onboarding.tsx (one reading, then disconnect)
 *            ble/useLiveTelemetry.ts (stay connected on the dashboard)
 *
 * What this file does, in order:
 *   1. Connect to the device id saved at pairing.
 *   2. Ask Android for a 185-byte MTU. The motion packet is 32 bytes, and the
 *      default BLE payload is only 20, so a small MTU would cut that packet off.
 *      iOS chooses its own MTU and ignores this request.
 *   3. Discover services, then subscribe to all four characteristics.
 *   4. On each packet, decode it and update the matching field.
 *   5. Hand the combined reading to the caller. ready is true once heart
 *      has reported. Temperature, motion, and bite fill in if those sensors started.
 */
import { Platform } from 'react-native';
import type { Device, Subscription } from 'react-native-ble-plx';
import { bleManager } from './bleManager';
import { base64ToBytes } from './bytes';
import {
  decodeBatteryPercent,
  decodeDeviceStatus,
  decodePacket,
  MOUTHGUARD_CHANNELS,
  readingToLine,
  type MouthguardReading,
  type PacketKind,
} from './protocol';

const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
const BATTERY_CHAR = '00002a19-0000-1000-8000-00805f9b34fb';
const DIAG_SERVICE = '63516b63-6f00-4e40-8145-e1bca41be346';
const DIAG_CHAR = '14cee3c0-a770-43c3-af60-4a56bb38e082';

export type MouthguardLink = {
  device: Device;
  stop: () => Promise<void>;
};

type SampleHandler = (reading: MouthguardReading) => void;

// One Bluetooth connection at a time. A second connect while the first is
// still opening makes the phone report "Operation was cancelled".
let bleGate: Promise<void> = Promise.resolve();

function afterCurrentBle<T>(task: () => Promise<T>): Promise<T> {
  const run = bleGate.then(task, task);
  bleGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function prepare(device: Device): Promise<Device> {
  if (Platform.OS === 'android') {
    try {
      await device.requestMTU(185);
    } catch {
      /* A failed MTU request still leaves the link up. Motion may arrive short. */
    }
  }
  await device.discoverAllServicesAndCharacteristics();
  return device;
}

/** Subscribe to heart, temperature, motion, and bite. One at a time so Android accepts each. */
async function listen(device: Device, onSample: SampleHandler): Promise<() => void> {
  const reading: MouthguardReading = {
    millis: 0,
    activeMinutes: 0,
    headAcceleration: null,
    rotationDps: null,
    highG: null,
    heartRate: null,
    spO2: null,
    bodyTempC: null,
    bodyTempF: null,
    biteLeft: null,
    biteRight: null,
    biteForce: null,
    batteryPercent: null,
    deviceStatus: null,
    ready: false,
    raw: '',
  };
  const seen: Record<PacketKind, boolean> = {
    heart: false,
    temperature: false,
    motion: false,
    bite: false,
  };

  const subscriptions: Subscription[] = [];
  for (const channel of MOUTHGUARD_CHANNELS) {
    subscriptions.push(
      device.monitorCharacteristicForService(
        channel.service,
        channel.characteristic,
        (_error, characteristic) => {
          if (!characteristic?.value) return;
          const update = decodePacket(channel.kind, base64ToBytes(characteristic.value));
          if (!update) return;

          seen[channel.kind] = true;
          if (update.millis != null) {
            reading.millis = update.millis;
            reading.activeMinutes = Math.max(0, Math.floor(update.millis / 60000));
          }
          if (update.heartRate !== undefined) reading.heartRate = update.heartRate;
          if (update.spO2 !== undefined) reading.spO2 = update.spO2;
          if (update.bodyTempC != null) reading.bodyTempC = update.bodyTempC;
          if (update.bodyTempF != null) reading.bodyTempF = update.bodyTempF;
          if (update.headAcceleration != null) reading.headAcceleration = update.headAcceleration;
          if (update.rotationDps != null) reading.rotationDps = update.rotationDps;
          if (update.highG != null) reading.highG = update.highG;
          if (update.biteLeft != null) reading.biteLeft = update.biteLeft;
          if (update.biteRight != null) reading.biteRight = update.biteRight;
          if (update.biteForce != null) reading.biteForce = update.biteForce;
          reading.ready = seen.heart;
          reading.raw = readingToLine(reading);

          // Copy so the screen does not see later packets rewrite an older reading.
          onSample({ ...reading });
        },
        `mouthguard-${channel.kind}`,
        // Temperature is an indication on the chip. The other three are notifications.
        channel.kind === 'temperature' ? 'indication' : 'notification',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const publish = () => onSample({ ...reading });

  try {
    const battery = await device.readCharacteristicForService(BATTERY_SERVICE, BATTERY_CHAR);
    const percent = battery?.value ? decodeBatteryPercent(base64ToBytes(battery.value)) : null;
    if (percent != null) {
      reading.batteryPercent = percent;
      publish();
    }
  } catch {
    /* The battery service is missing until this firmware image includes it. */
  }

  try {
    subscriptions.push(
      device.monitorCharacteristicForService(
        BATTERY_SERVICE,
        BATTERY_CHAR,
        (_error, characteristic) => {
          if (!characteristic?.value) return;
          const percent = decodeBatteryPercent(base64ToBytes(characteristic.value));
          if (percent == null) return;
          reading.batteryPercent = percent;
          publish();
        },
        'mouthguard-battery',
        'notification',
      ),
    );
  } catch {
    /* Keep the sensor stream up when this image has no battery characteristic. */
  }

  const pullStatus = async () => {
    try {
      const value = await device.readCharacteristicForService(DIAG_SERVICE, DIAG_CHAR);
      if (!value?.value) return;
      const status = decodeDeviceStatus(base64ToBytes(value.value));
      if (!status) return;
      reading.deviceStatus = status;
      publish();
    } catch {
      /* Older images have no diagnostics characteristic. */
    }
  };
  void pullStatus();
  const statusTimer = setInterval(() => void pullStatus(), 2000);

  return () => {
    clearInterval(statusTimer);
    for (const subscription of subscriptions) {
      try {
        subscription.remove();
      } catch {
        /* already removed */
      }
    }
  };
}

/** Dashboard: reconnect by id and keep listening until stop(). */
export async function startMouthguardStream(
  deviceId: string,
  onSample: SampleHandler,
  isCancelled: () => boolean = () => false,
): Promise<MouthguardLink> {
  return afterCurrentBle(async () => {
    if (isCancelled()) {
      throw new Error('Operation was cancelled');
    }

    await bleManager.cancelDeviceConnection(deviceId).catch(() => {});
    const device = await bleManager.connectToDevice(deviceId, {
      timeout: 20000,
      requestMTU: 185,
      refreshGatt: 'OnConnected',
    });
    if (isCancelled()) {
      await disconnectQuietly(device);
      throw new Error('Operation was cancelled');
    }

    try {
      await prepare(device);
    } catch (error) {
      await disconnectQuietly(device);
      throw error;
    }

    if (isCancelled()) {
      await disconnectQuietly(device);
      throw new Error('Operation was cancelled');
    }

    const unsubscribe = await listen(device, onSample);
    return {
      device,
      stop: async () => {
        await afterCurrentBle(async () => {
          unsubscribe();
          await disconnectQuietly(device);
        });
      },
    };
  });
}

/**
 * Pairing: connect, wait until the heart packet has arrived, then return.
 * Temperature, motion, and bite are included when those sensors have reported.
 * The caller saves the device id and disconnects.
 */
export async function waitForFirstReading(
  device: Device,
  timeoutMs = 30000,
): Promise<{ connected: Device; reading: MouthguardReading }> {
  const connected = await device.connect({ timeout: 20000, requestMTU: 185 });
  await prepare(connected);

  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    let settled = false;

    const finish = (ok: boolean, reading?: MouthguardReading, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      if (ok && reading) {
        resolve({ connected, reading });
        return;
      }
      connected.cancelConnection().catch(() => {});
      reject(error ?? new Error('No data from the mouthguard.'));
    };

    const timer = setTimeout(() => {
      finish(
        false,
        undefined,
        new Error(
          'Timed out waiting for sensor data. Keep the mouthguard close to the phone. If it asks to pair, put it on the charger and try again.',
        ),
      );
    }, timeoutMs);

    void listen(connected, (reading) => {
      // Wait for every packet. Stopping on heart alone made the phone hang up
      // before temperature, motion, and bite arrived.
      // ready is the heart packet, including bpm 0 (no mouth contact yet).
      if (
        reading.ready &&
        reading.bodyTempF != null &&
        reading.headAcceleration != null &&
        reading.biteForce != null
      ) {
        finish(true, reading);
      }
    }).then((stop) => {
      if (settled) {
        stop();
        return;
      }
      unsubscribe = stop;
    });
  });
}

/** Release firmware drops a link that never encrypts. The charger opens pairing. */
export function explainMouthguardError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/auth|pair|encrypt|secur|bond|insufficient/i.test(message)) {
    return 'Pairing was refused. Put the mouthguard on its charger, then connect again.';
  }
  return message;
}

export async function disconnectQuietly(device: Device): Promise<void> {
  try {
    await device.cancelConnection();
  } catch {
    /* already disconnected */
  }
}
