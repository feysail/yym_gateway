# Master Testing Cheat Sheet: Standalone Hub, Gateway, Env Sensor & RGBW

This document contains the complete setup and operational commands for the **3-Channel Smart Lighting Gateway**, **Environmental Weather Sensor (RS485-2)**, and **RGBW LED Controller**, updated for your current network:

- **Gateway IP:** `192.168.12.1` (SSH/HTTP user: `admin`, password: `admin`)
- **Host PC IP:** `192.168.12.143`
- **Standalone Hub Dashboard (No EMQX Required):** `http://localhost:8090/`
- **Embedded MQTT Port (in `server.js`):** `1883`

---

## 0. Prerequisite Setup (No EMQX Mode)

### On Your PC (PowerShell)
1. *(Only if Docker EMQX was running previously)* Stop EMQX so port `1883` is free for `server.js`:
   ```powershell
   docker stop emqx
   ```
2. Verify your PC's IPv4 address is `192.168.12.143`:
   ```powershell
   ipconfig
   ```
3. Launch the standalone 3-module controller & embedded MQTT broker (or double-click `start_dashboard.bat`):
   ```powershell
   node server.js
   ```
4. Open **http://localhost:8090/** in your browser.

### On Gateway (`ssh admin@192.168.12.1`)
1. Check the gateway's UID (`save.txt` or running `rcapp`):
   ```sh
   cat /userSpace/bin/save.txt
   ps | grep rcapp
   ```
2. Set the system clock (needed if unit lacks CR2032 RTC battery):
   ```sh
   date -s "2026-12-15 10:00:00"
   ```
   *(Or click **🕒 Sync Clock** in the Web Dashboard top bar.)*
3. Configure gateway to connect directly to your Host PC (`192.168.12.143:1883`):
   ```sh
   /userSpace/bin/init.sh 0.0.0.0 192.168.12.143 20261012150302 1 1 60 1883
   ```
   *(Or for quick foreground test without rebooting):*
   ```sh
   /userSpace/bin/rcapp221126 20261012150302 192.168.12.143 1883 60
   ```

> [!IMPORTANT]
> **Downlink vs Uplink Topics (Used Automatically by `server.js`)**
> * **Downlink Control Topic:** `$s2d/mcu3/push/<BASE_UID>` (e.g. `$s2d/mcu3/push/20261012150302`) — **ALWAYS** uses the Master Base UID starting with `2`, even for Channels 2 & 3!
> * **Uplink Telemetry Topic:** `$d2s/mcu3/push` — Gateway sends `opcode: 201` (Power/Status), `opcode: 202` (Schedules), and `opcode: 89` (RS485 Sensor Reply).

---

## 1. Module 1: Lamp Control (Channels 1, 2, 3) — Opcode 101

| Action | Dashboard REST API (`http://localhost:8090`) | Raw Gateway JSON Payload (`$s2d/mcu3/push/<BASE_UID>`) |
| :--- | :--- | :--- |
| **Ch 1 ON (100%)** | `POST /api/lamp` `{"ch":1,"state":"on"}` | `{"opcode":101,"uid":"20261012150302","act":1,"dim":100}` |
| **Ch 1 Dim 50%** | `POST /api/lamp` `{"ch":1,"state":"dim","dim":50}` | `{"opcode":101,"uid":"20261012150302","act":71,"dim":50}` |
| **Ch 1 OFF** | `POST /api/lamp` `{"ch":1,"state":"off"}` | `{"opcode":101,"uid":"20261012150302","act":0,"dim":0}` |
| **Ch 2 ON (100%)** | `POST /api/lamp` `{"ch":2,"state":"on"}` | `{"opcode":101,"uid":"90261012150302","act":1,"dim":100}` |
| **Ch 2 Dim 30%** | `POST /api/lamp` `{"ch":2,"state":"dim","dim":30}` | `{"opcode":101,"uid":"90261012150302","act":71,"dim":30}` |
| **Ch 2 OFF** | `POST /api/lamp` `{"ch":2,"state":"off"}` | `{"opcode":101,"uid":"90261012150302","act":0,"dim":0}` |
| **Ch 3 ON (Relay)** | `POST /api/lamp` `{"ch":3,"state":"on"}` | `{"opcode":101,"uid":"80261012150302","act":1,"dim":100}` |
| **Ch 3 OFF (Relay)** | `POST /api/lamp` `{"ch":3,"state":"off"}` | `{"opcode":101,"uid":"80261012150302","act":0,"dim":0}` |

---

## 2. Auxiliary DC Power Rails (12V & 24V) — Opcode 103

| Action | Dashboard REST API | Raw Gateway JSON Payload |
| :--- | :--- | :--- |
| **12V DC ON (Powers Env Sensor)** | `POST /api/dc` `{"rail":1,"state":"on"}` | `{"opcode":103,"uid":"20261012150302","act":1,"num":1}` |
| **12V DC OFF** | `POST /api/dc` `{"rail":1,"state":"off"}` | `{"opcode":103,"uid":"20261012150302","act":0,"num":1}` |
| **24V DC ON** | `POST /api/dc` `{"rail":2,"state":"on"}` | `{"opcode":103,"uid":"20261012150302","act":1,"num":2}` |
| **24V DC OFF** | `POST /api/dc` `{"rail":2,"state":"off"}` | `{"opcode":103,"uid":"20261012150302","act":0,"num":2}` |

---

## 3. Module 2: Environmental Weather Sensor (RS485-2 Modbus RTU)

*(Ensure **12V DC Power** is turned ON first! Serial config: `9600 bps, 8N1` on `/dev/ttyS2`, default broadcast slave ID `255` / `0xFF`.)*

| Action | Dashboard REST API | Raw Gateway JSON Payload (`$s2d/mcu3/push/<BASE_UID>`) |
| :--- | :--- | :--- |
| **Poll Regs 0x0001–0x000A** | `POST /api/sensor/poll` `{"devAddr":255,"regAddr":"0001","len":10}` | `{"opcode":99,"devAddr":255,"fcode":3,"regAddr":"0001","len":10,"rsData":""}` |
| **Poll Core Weather (0x0009–0x000D)** | `POST /api/sensor/poll` `{"devAddr":255,"regAddr":"0009","len":5}` | `{"opcode":99,"devAddr":255,"fcode":3,"regAddr":"0009","len":5,"rsData":""}` |
| **Poll Full 21 Params (0x0001–0x0015)** | `POST /api/sensor/poll` `{"devAddr":255,"regAddr":"0001","len":21}` | `{"opcode":99,"devAddr":255,"fcode":3,"regAddr":"0001","len":21,"rsData":""}` |

### Sensor Register Decoding Reference (`enviromental.pdf`, pp. 33–36)
* `0x0001`: Acoustic Noise (`val / 10` dB)
* `0x0002–0x0006`: H₂S/TVOC, SO₂, NO₂, CO, O₃ (`val` ppb)
* `0x0007 / 0x0008 / 0x0014 / 0x0015`: PM2.5, PM10, TSP, PM1.0 (`val` µg/m³)
* `0x0009`: Air Temperature (`val / 100 - 40` °C)
* `0x000A`: Relative Humidity (`val / 100` %RH)
* `0x000B`: Atmospheric Pressure (`val / 10` hPa)
* `0x000C`: Wind Speed (`val / 100` m/s)
* `0x000D`: Wind Direction (`val / 10` °)
* `0x000E`: Rainfall (`val / 10` mm)
* `0x000F`: Solar Radiation (`val` W/m²)
* `0x0010`: Illuminance (`val * 10` Lux)
* `0x0011`: UV Index (`val * 0.1`)
* `0x0012`: CO₂ (`val` ppm)
* `0x0013`: Negative Oxygen Ions (`val * 10` ions/cm³)

---

## 4. Module 3: RGBW Controller on This Gateway (`192.168.12.1`)

Because `rcapp221126`'s `opcode: 99` validates strictly Modbus `fcode: 3` and `fcode: 16`, **WE-10x A5 Binary RGBW frames** are transmitted cleanly to `/dev/ttyS2` without disturbing `rcapp`'s Env Sensor reads via:
- **HTTP `/apply.cgi` (`/dev/ttyS2`)** *(Works automatically out of the box)*, OR
- **Write-Only TCP Bridge (`192.168.12.1:5021 > /dev/ttyS2`)** *(Click **Enable Gateway Write-Only TCP Bridge (:5021)** in the RGBW tab or run the command below on gateway SSH)*:
  ```sh
  stty -F /dev/ttyS2 9600 cs8 -cstopb -parenb raw
  while true; do nc -l -p 5021 > /dev/ttyS2; done &
  ```

### WE-10x Binary Frames (9600 8N1)

| Action | Dashboard REST API (`http://localhost:8090`) | Binary Frame Hex (RS485 `/dev/ttyS2`) |
| :--- | :--- | :--- |
| **Pure Red** | `POST /api/rgb/color` `{"r":255,"g":0,"b":0,"w":0}` | `A5 07 FF A0 FF 00 00 00 EE 5A` |
| **Pure Green** | `POST /api/rgb/color` `{"r":0,"g":255,"b":0,"w":0}` | `A5 07 FF A0 00 FF 00 00 EE 5A` |
| **Pure Blue** | `POST /api/rgb/color` `{"r":0,"g":0,"b":255,"w":0}` | `A5 07 FF A0 00 00 FF 00 EE 5A` |
| **Warm White** | `POST /api/rgb/color` `{"r":255,"g":160,"b":64,"w":255}` | `A5 07 FF A0 FF A0 40 FF EE 5A` |
| **Blackout OFF** | `POST /api/rgb/color` `{"r":0,"g":0,"b":0,"w":0,"power":false}` | `A5 07 FF A0 00 00 00 00 EE 5A` |
| **Ch Dim (Red @ 128)** | `POST /api/rgb/channel` `{"channel":1,"value":128}` | `A5 07 FF A1 03 01 80 01 EE 5A` |
| **7-Color Jump (HW)** | `POST /api/rgb/effect` `{"effect":"jump7"}` | `A5 0A FF A1 02 06 10 10 FF 08 FF EE 5A` |
| **Breathing (HW)** | `POST /api/rgb/effect` `{"effect":"breathe"}` | `A5 07 FF A1 01 06 00 FF EE 5A` |
| **Rainbow Loop (SW)** | `POST /api/rgb/effect` `{"effect":"rainbow"}` | *(Software color sequence)* |
| **Strobe (SW)** | `POST /api/rgb/effect` `{"effect":"strobe"}` | *(2.5 Hz high-visibility pulse)* |

*(If using a **ZF-DIMRGB-V21** Modbus RTU RGB controller instead of WE-10x, select **ZF-DIMRGB Modbus (OP99 FC16)** in the RGBW tab to dispatch `fcode: 16` writes via `opcode: 99` at `regAddr: "0100"`.)*

---

## 5. Automated Schedules & Utility Commands (Opcodes 102, 113, 114, 201)

* **Schedule Interval (Opcode 102 — Ch 2 ON 18:00, OFF 06:00):**
  ```json
  {
    "opcode": 102,
    "uid": "90261012150302",
    "num": 2,
    "week": 127,
    "data": [
      { "mode": 0, "hour": 18, "min": 0, "onoff": 1, "dimmer": 100 },
      { "mode": 0, "hour": 6,  "min": 0, "onoff": 0, "dimmer": 0 }
    ]
  }
  ```
* **Clear Schedule:** `{"opcode":102,"uid":"20261012150302","num":0,"week":0,"data":[]}`
* **Set Lat/Lon/Timezone (Opcode 113):** `{"opcode":113,"uid":"20261012150302","location":"#9.02497#38.74689#3#"}`
* **Reset Energy Counter `wALL` (Opcode 114):** `{"opcode":114,"uid":"20261012150302"}`
