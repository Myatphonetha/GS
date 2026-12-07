/*
 * Smart Mouthguard firmware for the Nordic nRF52840 DK.
 *
 * Open this folder in the nRF Connect for VS Code extension.
 * Board: nrf52840dk/nrf52840
 *
 * The phone app looks for the name "Smart Mouthguard" and the same four
 * service IDs as GS/GS.ino. Packets carry readings from the sensors on the
 * Arduino header, using the same scaling as that sketch:
 *   I2C SDA/SCL: ADS1015 (0x48) thermistor + bite, ICM20948 (0x69) motion,
 *                MAX30102 (0x57) heart rate when that part is fitted
 *   SPI D11/D12/D13, CS on D10: ADXL375 high-g accelerometer
 * A channel is left out of the packet until that sensor answers.
 * LED1 blinks once a second while advertising.
 */

#include <errno.h>
#include <math.h>
#include <string.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/i2c.h>
#include <zephyr/drivers/spi.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/uuid.h>

/* Same parts and pins as GS/GS.ino, mapped onto the DK Arduino header. */
#define ADS1015_ADDR 0x48
#define ICM20948_ADDR 0x69
#define MAX30102_ADDR 0x57
#define ADS_THM_CH 0
#define ADS_FSR_L_CH 1
#define ADS_FSR_R_CH 2

#define BETA 3969.0f
#define THERMISTOR_NOMINAL 10000.0f
#define TEMPERATURE_NOMINAL 25.0f
#define SERIES_RESISTOR 10000.0f
#define VREF 3.3f
#define RF 100000.0f

#define ICM_REG_BANK_SEL 0x7F
#define ICM_WHO_AM_I 0x00
#define ICM_PWR_MGMT_1 0x06
#define ICM_PWR_MGMT_2 0x07
#define ICM_ACCEL_XOUT_H 0x2D
#define ICM_GYRO_XOUT_H 0x33
#define ICM_WHO_AM_I_VAL 0xEA

#define ADXL375_WHO_AM_I 0x00
#define ADXL375_POWER_CTL 0x2D
#define ADXL375_DATAX0 0x32
#define ADXL375_WHO_AM_I_VAL 0xE5

#define MAX_REG_FIFO_DATA 0x07
#define MAX_REG_FIFO_CONFIG 0x08
#define MAX_REG_MODE_CONFIG 0x09
#define MAX_REG_SPO2_CONFIG 0x0A
#define MAX_REG_LED1_PA 0x0C
#define MAX_REG_LED2_PA 0x0D
#define MAX_REG_PART_ID 0xFF

#define HEART_SVC_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0xa329162e, 0xbf3d, 0x4f73, 0x9a1a, 0xbb8ccfe142e7))
#define HEART_CHR_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0x0a21fc6f, 0x6edb, 0x4086, 0x9460, 0x0eccb35150fb))

#define TEMP_SVC_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0xd2a95330, 0xd754, 0x4a5b, 0xbb74, 0xb1b09bef98f5))
#define TEMP_CHR_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0x6896072b, 0x24ce, 0x4982, 0xac6a, 0x899fa7183069))

#define MOTION_SVC_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0x5f07ce79, 0x170a, 0x4c45, 0xb8ca, 0xeae29004e45f))
#define MOTION_CHR_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0xd2e9a9c2, 0xa94b, 0x42cb, 0xb11d, 0xb76549e7a164))

#define BITE_SVC_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0x56f38df0, 0xe65b, 0x4190, 0xa3da, 0x9f941c9d1763))
#define BITE_CHR_UUID BT_UUID_DECLARE_128(BT_UUID_128_ENCODE(0xf86a2066, 0x5203, 0x4bed, 0xb090, 0xac0b89e68d81))

struct __attribute__((packed)) hrm_packet {
	uint8_t heart_rate;
	uint32_t timestamp;
};

struct __attribute__((packed)) htm_packet {
	int16_t temperature;
	uint32_t timestamp;
};

struct __attribute__((packed)) fsr_packet {
	int16_t left_bite;
	int16_t right_bite;
	uint32_t timestamp;
};

struct __attribute__((packed)) motion_packet {
	int16_t gyro[3];
	int16_t accel16[3];
	int16_t accel200[3];
	int16_t mag[3];
	uint16_t bite_l;
	uint16_t bite_r;
	uint32_t timestamp;
};

static bool heart_notify_on;
static bool temp_indicate_on;
static bool motion_notify_on;
static bool bite_notify_on;
static bool temp_indicate_busy;
static struct htm_packet temp_packet;
static struct bt_gatt_indicate_params temp_indicate;
static struct bt_conn *current_conn;

static const struct gpio_dt_spec led = GPIO_DT_SPEC_GET(DT_ALIAS(led0), gpios);
/* Arduino D10 on the DK is P1.12, the ADXL375 chip select. */
static const struct gpio_dt_spec adxl_cs = {
	.port = DEVICE_DT_GET(DT_NODELABEL(gpio1)),
	.pin = 12,
	.dt_flags = GPIO_ACTIVE_LOW,
};

static const struct device *i2c_bus = DEVICE_DT_GET(DT_NODELABEL(arduino_i2c));
static const struct device *spi_bus = DEVICE_DT_GET(DT_NODELABEL(arduino_spi));
static const struct spi_config adxl_spi = {
	.frequency = 4000000,
	.operation = SPI_WORD_SET(8) | SPI_TRANSFER_MSB | SPI_MODE_CPOL | SPI_MODE_CPHA,
};

static bool ads_ready;
static bool icm_ready;
static bool adxl_ready;
static bool heart_ready;
static int16_t latest_temp_c100;
static int16_t latest_bite_l;
static int16_t latest_bite_r;
static int16_t latest_gyro[3];
static int16_t latest_accel16[3];
static int16_t latest_accel200[3];
static uint8_t latest_bpm;
static float hr_baseline;
static bool hr_above;
static uint32_t hr_last_beat_ms;

/* Sends as soon as the phone turns a packet on, instead of waiting for the 1 second loop. */
static void send_if_enabled(struct k_work *work);
static K_WORK_DEFINE(send_work, send_if_enabled);

static void heart_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	heart_notify_on = (value == BT_GATT_CCC_NOTIFY);
	printk("Heart notify %s\n", heart_notify_on ? "on" : "off");
	if (heart_notify_on) {
		k_work_submit(&send_work);
	}
}

static void temp_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	temp_indicate_on = (value == BT_GATT_CCC_INDICATE);
	printk("Temp indicate %s\n", temp_indicate_on ? "on" : "off");
	if (temp_indicate_on) {
		k_work_submit(&send_work);
	}
}

static void motion_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	motion_notify_on = (value == BT_GATT_CCC_NOTIFY);
	printk("Motion notify %s\n", motion_notify_on ? "on" : "off");
	if (motion_notify_on) {
		k_work_submit(&send_work);
	}
}

static void bite_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	bite_notify_on = (value == BT_GATT_CCC_NOTIFY);
	printk("Bite notify %s\n", bite_notify_on ? "on" : "off");
	if (bite_notify_on) {
		k_work_submit(&send_work);
	}
}

BT_GATT_SERVICE_DEFINE(heart_svc,
	BT_GATT_PRIMARY_SERVICE(HEART_SVC_UUID),
	BT_GATT_CHARACTERISTIC(HEART_CHR_UUID,
			       BT_GATT_CHRC_NOTIFY,
			       BT_GATT_PERM_NONE,
			       NULL, NULL, NULL),
	BT_GATT_CCC(heart_ccc_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),
);

BT_GATT_SERVICE_DEFINE(temp_svc,
	BT_GATT_PRIMARY_SERVICE(TEMP_SVC_UUID),
	BT_GATT_CHARACTERISTIC(TEMP_CHR_UUID,
			       BT_GATT_CHRC_INDICATE,
			       BT_GATT_PERM_NONE,
			       NULL, NULL, NULL),
	BT_GATT_CCC(temp_ccc_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),
);

BT_GATT_SERVICE_DEFINE(motion_svc,
	BT_GATT_PRIMARY_SERVICE(MOTION_SVC_UUID),
	BT_GATT_CHARACTERISTIC(MOTION_CHR_UUID,
			       BT_GATT_CHRC_NOTIFY,
			       BT_GATT_PERM_NONE,
			       NULL, NULL, NULL),
	BT_GATT_CCC(motion_ccc_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),
);

BT_GATT_SERVICE_DEFINE(bite_svc,
	BT_GATT_PRIMARY_SERVICE(BITE_SVC_UUID),
	BT_GATT_CHARACTERISTIC(BITE_CHR_UUID,
			       BT_GATT_CHRC_NOTIFY,
			       BT_GATT_PERM_NONE,
			       NULL, NULL, NULL),
	BT_GATT_CCC(bite_ccc_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),
);

static int start_advertising(void)
{
	const struct bt_data ad[] = {
		BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
	};
	const struct bt_data sd[] = {
		BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME,
			sizeof(CONFIG_BT_DEVICE_NAME) - 1),
	};

	return bt_le_adv_start(BT_LE_ADV_CONN_FAST_1, ad, ARRAY_SIZE(ad), sd, ARRAY_SIZE(sd));
}

/* A disconnect stops advertising. Without this, the phone cannot connect again until RESET. */
static void advertise_again(struct k_work *work)
{
	int err = start_advertising();

	ARG_UNUSED(work);
	if (err) {
		printk("Advertising failed to restart: %d\n", err);
		return;
	}
	printk("Advertising again\n");
}

static K_WORK_DEFINE(adv_work, advertise_again);

static void connected(struct bt_conn *conn, uint8_t err)
{
	if (err) {
		printk("Connect failed %u\n", err);
		return;
	}
	current_conn = bt_conn_ref(conn);
	printk("Phone connected\n");
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
	printk("Phone disconnected, reason %u\n", reason);
	if (current_conn) {
		bt_conn_unref(current_conn);
		current_conn = NULL;
	}
	heart_notify_on = false;
	temp_indicate_on = false;
	motion_notify_on = false;
	bite_notify_on = false;
	temp_indicate_busy = false;
	ARG_UNUSED(conn);
	k_work_submit(&adv_work);
}

BT_CONN_CB_DEFINE(conn_callbacks) = {
	.connected = connected,
	.disconnected = disconnected,
};

static void notify_packet(const char *name, const struct bt_gatt_attr *attr,
			  const void *data, uint16_t len)
{
	int err = bt_gatt_notify(current_conn, attr, data, len);

	if (err) {
		printk("%s notify failed: %d\n", name, err);
	}
}

static void temp_indicate_done(struct bt_gatt_indicate_params *params)
{
	ARG_UNUSED(params);
	temp_indicate_busy = false;
}

static int i2c_read_regs(uint8_t addr, uint8_t reg, uint8_t *buf, size_t len)
{
	return i2c_write_read(i2c_bus, addr, &reg, 1, buf, len);
}

static int i2c_write_reg(uint8_t addr, uint8_t reg, uint8_t val)
{
	uint8_t buf[2] = { reg, val };

	return i2c_write(i2c_bus, buf, sizeof(buf), addr);
}

/* ADS1015, ±6.144 V, single-shot. Result is a left-justified 12-bit count. */
static int ads_read_channel(uint8_t channel, int16_t *counts)
{
	static const uint8_t mux[] = { 0xC1, 0xD1, 0xE1, 0xF1 };
	uint8_t cfg[3];
	uint8_t raw[2];
	int err;

	if (channel > 3) {
		return -EINVAL;
	}
	cfg[0] = 0x01;
	cfg[1] = mux[channel];
	cfg[2] = 0x83;
	err = i2c_write(i2c_bus, cfg, sizeof(cfg), ADS1015_ADDR);
	if (err) {
		return err;
	}
	k_msleep(2);
	err = i2c_read_regs(ADS1015_ADDR, 0x00, raw, sizeof(raw));
	if (err) {
		return err;
	}
	*counts = (int16_t)((raw[0] << 8) | raw[1]) >> 4;
	return 0;
}

static float ads_volts(int16_t counts)
{
	return (float)counts * 0.003f;
}

static float voltage_to_c(float voltage)
{
	float resistance;
	float steinhart;

	if (voltage < 0.05f || voltage >= VREF) {
		return 0.0f;
	}
	resistance = SERIES_RESISTOR * (VREF / voltage - 1.0f);
	steinhart = logf(resistance / THERMISTOR_NOMINAL) / BETA;
	steinhart += 1.0f / (TEMPERATURE_NOMINAL + 273.15f);
	return (1.0f / steinhart) - 273.15f;
}

static float voltage_to_force(float voltage)
{
	float rs;

	if (voltage <= 0.01f) {
		return 0.0f;
	}
	rs = (RF * VREF) / voltage;
	if (rs >= 1000000.0f) {
		return 0.0f;
	}
	return 111000.0f / rs;
}

static int16_t be16(const uint8_t *p)
{
	return (int16_t)((p[0] << 8) | p[1]);
}

static int adxl_xfer(const uint8_t *tx, size_t tx_len, uint8_t *rx, size_t rx_len)
{
	struct spi_buf txb = { .buf = (void *)tx, .len = tx_len };
	struct spi_buf rxb = { .buf = rx, .len = rx_len };
	const struct spi_buf_set txs = { .buffers = &txb, .count = 1 };
	const struct spi_buf_set rxs = { .buffers = &rxb, .count = 1 };
	int err;

	gpio_pin_set_dt(&adxl_cs, 1);
	err = spi_transceive(spi_bus, &adxl_spi, &txs, rx ? &rxs : NULL);
	gpio_pin_set_dt(&adxl_cs, 0);
	return err;
}

static int sensors_init(void)
{
	uint8_t id;
	int err;

	if (!device_is_ready(i2c_bus)) {
		printk("I2C bus is not ready\n");
		return -ENODEV;
	}

	err = i2c_read_regs(ADS1015_ADDR, 0x01, &id, 1);
	ads_ready = (err == 0);
	printk("ADS1015 %s\n", ads_ready ? "found" : "not found");

	err = i2c_read_regs(ICM20948_ADDR, ICM_WHO_AM_I, &id, 1);
	if (!err && id == ICM_WHO_AM_I_VAL) {
		i2c_write_reg(ICM20948_ADDR, ICM_REG_BANK_SEL, 0x00);
		i2c_write_reg(ICM20948_ADDR, ICM_PWR_MGMT_1, 0x01);
		k_msleep(10);
		i2c_write_reg(ICM20948_ADDR, ICM_PWR_MGMT_2, 0x00);
		icm_ready = true;
	}
	printk("ICM20948 %s\n", icm_ready ? "found" : "not found");

	if (device_is_ready(spi_bus) && gpio_is_ready_dt(&adxl_cs)) {
		uint8_t cmd[2] = { ADXL375_WHO_AM_I | 0x80, 0x00 };
		uint8_t rx[2];

		gpio_pin_configure_dt(&adxl_cs, GPIO_OUTPUT_INACTIVE);
		err = adxl_xfer(cmd, sizeof(cmd), rx, sizeof(rx));
		if (!err && rx[1] == ADXL375_WHO_AM_I_VAL) {
			uint8_t pwr[2] = { ADXL375_POWER_CTL, 0x08 };

			adxl_xfer(pwr, sizeof(pwr), NULL, 0);
			adxl_ready = true;
		}
	}
	printk("ADXL375 %s\n", adxl_ready ? "found" : "not found");

	err = i2c_read_regs(MAX30102_ADDR, MAX_REG_PART_ID, &id, 1);
	if (!err && id == 0x15) {
		i2c_write_reg(MAX30102_ADDR, MAX_REG_MODE_CONFIG, 0x40);
		k_msleep(10);
		i2c_write_reg(MAX30102_ADDR, MAX_REG_FIFO_CONFIG, 0x4F);
		i2c_write_reg(MAX30102_ADDR, MAX_REG_SPO2_CONFIG, 0x27);
		i2c_write_reg(MAX30102_ADDR, MAX_REG_LED1_PA, 0x24);
		i2c_write_reg(MAX30102_ADDR, MAX_REG_LED2_PA, 0x24);
		i2c_write_reg(MAX30102_ADDR, MAX_REG_MODE_CONFIG, 0x03);
		heart_ready = true;
	}
	printk("MAX30102 %s\n", heart_ready ? "found" : "not found");
	return 0;
}

static void sample_ads(void)
{
	int16_t counts;
	float volts;
	float celsius;

	if (!ads_ready) {
		return;
	}
	if (ads_read_channel(ADS_THM_CH, &counts) == 0) {
		volts = ads_volts(counts);
		celsius = voltage_to_c(volts);
		latest_temp_c100 = (int16_t)(celsius * 100.0f);
	}
	if (ads_read_channel(ADS_FSR_L_CH, &counts) == 0) {
		latest_bite_l = (int16_t)(voltage_to_force(ads_volts(counts)) * 100.0f);
	}
	if (ads_read_channel(ADS_FSR_R_CH, &counts) == 0) {
		latest_bite_r = (int16_t)(voltage_to_force(ads_volts(counts)) * 100.0f);
	}
}

static void sample_motion(void)
{
	uint8_t raw[6];
	int i;

	if (icm_ready && i2c_read_regs(ICM20948_ADDR, ICM_ACCEL_XOUT_H, raw, sizeof(raw)) == 0) {
		for (i = 0; i < 3; i++) {
			float mss = ((float)be16(&raw[i * 2]) / 16384.0f) * 9.80665f;

			latest_accel16[i] = (int16_t)(mss * 100.0f);
		}
	}
	if (icm_ready && i2c_read_regs(ICM20948_ADDR, ICM_GYRO_XOUT_H, raw, sizeof(raw)) == 0) {
		for (i = 0; i < 3; i++) {
			float rad = ((float)be16(&raw[i * 2]) / 131.0f) * 0.0174532925f;

			latest_gyro[i] = (int16_t)(rad * 1000.0f);
		}
	}
	if (adxl_ready) {
		uint8_t cmd[7] = { ADXL375_DATAX0 | 0xC0 };
		uint8_t rx[7];

		if (adxl_xfer(cmd, sizeof(cmd), rx, sizeof(rx)) == 0) {
			for (i = 0; i < 3; i++) {
				int16_t sample = (int16_t)(rx[1 + i * 2] | (rx[2 + i * 2] << 8));
				float mss = ((float)sample / 20.5f) * 9.80665f;

				latest_accel200[i] = (int16_t)(mss * 1000.0f);
			}
		}
	}
}

/* One FIFO sample from the MAX30102. A rising edge on the IR signal is one beat. */
static void sample_heart(uint32_t now)
{
	uint8_t raw[6];
	uint32_t ir;
	float ac;
	uint32_t gap;

	if (!heart_ready || i2c_read_regs(MAX30102_ADDR, MAX_REG_FIFO_DATA, raw, sizeof(raw))) {
		return;
	}
	ir = ((uint32_t)raw[0] << 16) | ((uint32_t)raw[1] << 8) | raw[2];
	ir &= 0x3FFFF;
	if (ir < 10000) {
		latest_bpm = 0;
		hr_above = false;
		return;
	}
	if (hr_baseline == 0.0f) {
		hr_baseline = (float)ir;
	}
	hr_baseline += ((float)ir - hr_baseline) * 0.05f;
	ac = (float)ir - hr_baseline;
	if (!hr_above && ac > 400.0f) {
		hr_above = true;
		gap = now - hr_last_beat_ms;
		if (hr_last_beat_ms != 0 && gap > 300 && gap < 2000) {
			latest_bpm = (uint8_t)(60000U / gap);
		}
		hr_last_beat_ms = now;
	} else if (hr_above && ac < 0.0f) {
		hr_above = false;
	}
}

static void sample_sensors(uint32_t now)
{
	sample_ads();
	sample_motion();
	sample_heart(now);
}

static void send_heart(uint32_t now)
{
	struct hrm_packet packet = {
		.heart_rate = latest_bpm,
		.timestamp = now,
	};

	if (!heart_ready || latest_bpm == 0) {
		return;
	}
	/* attrs[2] is the characteristic value. 0 is the service, 1 is the declaration. */
	notify_packet("Heart", &heart_svc.attrs[2], &packet, sizeof(packet));
}

static void send_temp(uint32_t now)
{
	int err;

	if (temp_indicate_busy) {
		return;
	}

	if (!ads_ready) {
		return;
	}
	/* Celsius × 100. The phone turns that into Fahrenheit. */
	temp_packet.temperature = latest_temp_c100;
	temp_packet.timestamp = now;

	memset(&temp_indicate, 0, sizeof(temp_indicate));
	temp_indicate.attr = &temp_svc.attrs[2];
	temp_indicate.data = &temp_packet;
	temp_indicate.len = sizeof(temp_packet);
	temp_indicate.destroy = temp_indicate_done;
	temp_indicate_busy = true;

	err = bt_gatt_indicate(current_conn, &temp_indicate);
	if (err) {
		temp_indicate_busy = false;
		printk("Temp indicate failed: %d\n", err);
	}
}

static void send_motion(uint32_t now)
{
	struct motion_packet packet = {0};

	if (!icm_ready && !adxl_ready) {
		return;
	}
	/* accel16 is m/s² × 100, the same scale the phone turns into g. */
	memcpy(packet.gyro, latest_gyro, sizeof(packet.gyro));
	memcpy(packet.accel16, latest_accel16, sizeof(packet.accel16));
	memcpy(packet.accel200, latest_accel200, sizeof(packet.accel200));
	packet.timestamp = now;
	notify_packet("Motion", &motion_svc.attrs[2], &packet, sizeof(packet));
}

static void send_bite(uint32_t now)
{
	struct fsr_packet packet = {
		.left_bite = latest_bite_l,
		.right_bite = latest_bite_r,
		.timestamp = now,
	};

	if (!ads_ready) {
		return;
	}
	/* Force × 100. The phone keeps the larger of the two sides. */
	notify_packet("Bite", &bite_svc.attrs[2], &packet, sizeof(packet));
}

static void send_if_enabled(struct k_work *work)
{
	uint32_t now = k_uptime_get_32();

	ARG_UNUSED(work);
	if (!current_conn) {
		return;
	}
	if (heart_notify_on) {
		send_heart(now);
	}
	if (temp_indicate_on) {
		send_temp(now);
	}
	if (motion_notify_on) {
		send_motion(now);
	}
	if (bite_notify_on) {
		send_bite(now);
	}
	printk("Sent packets\n");
}

int main(void)
{
	int err;

	if (!gpio_is_ready_dt(&led)) {
		printk("LED is not ready\n");
		return 0;
	}
	gpio_pin_configure_dt(&led, GPIO_OUTPUT_INACTIVE);

	err = bt_enable(NULL);
	if (err) {
		printk("Bluetooth failed to start: %d\n", err);
		return 0;
	}

	err = start_advertising();
	if (err) {
		printk("Advertising failed to start: %d\n", err);
		return 0;
	}

	sensors_init();
	printk("Setup complete. Advertising...\n");

	while (1) {
		static int32_t last_send_ms = -1000;
		uint32_t now = k_uptime_get_32();

		sample_sensors(now);
		if ((int32_t)(now - last_send_ms) >= 1000) {
			last_send_ms = (int32_t)now;
			gpio_pin_toggle_dt(&led);
			if (current_conn && heart_notify_on) {
				send_heart(now);
			}
			if (current_conn && temp_indicate_on) {
				send_temp(now);
			}
			if (current_conn && motion_notify_on) {
				send_motion(now);
			}
			if (current_conn && bite_notify_on) {
				send_bite(now);
			}
		}
		/* Heart-rate samples need to be faster than the one-second packets. */
		k_msleep(20);
	}
}
