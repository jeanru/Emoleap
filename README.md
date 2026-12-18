# EmoLeap — 双板情绪识别游戏

用 **M5StickS3 (ESP32-S3)** 采集语音、**AI Passport (ESP32-C3)** 做胸牌显示与判分、
**手机网关** 统一调 Qwen 实时 ASR 情绪接口的参考工程。

架构采用端-边-云「快慢双系统」（System 1 / System 2）：

```
 ┌─────────────────────────── S3 (System 1 · 传感器/本地推理) ───────────────────────────┐
 │  本地 TinyML SER + VAD 切片（≤4s）                                                     │
 │    ├─ BLE notify ───────即时──────▶ C3 胸牌：先换脸（不判分）                          │
 │    └─ UDP label/audio/heartbeat ──低延迟──▶ ┌──────────────────────────────────────┐  │
 └─────────────────────────────────────────────│  手机网关（仲裁者 · System 2）        │  │
                                               │  ──────────────────────────────────  │  │
                                               │  ① 收 S3 label → 立即广播快结果给 VR  │  │
                                               │  ② 收 audio_end → 调 Qwen 云端复核    │  │
                                               │  ③ 仲裁：                             │  │
                                               │      一致   → source=arbitrated 确认   │  │
                                               │      不一致 → source=cloud 云端修正    │  │
                                               │      超时   → source=s3 + degraded    │  │
                                               └───────────────┬──────────────────────┘  │
                                        WebSocket 最终结果 ────┤                          │
                                 ┌────────────────────────────┴───────────┐               │
                                 ▼                                        ▼               │
                           C3（判分权威 + 黄灯）                      VR（蝴蝶特效终端）     │
                           degraded:true → 顶部黄灯条 “本地模式”      点击蝴蝶/区域回传击中 │
```

- **C3 是判分权威**（WebSocket 最终仲裁结果），S3 是传感器，手机是网关/VR 中继。
- **S3 不再直连云端**：S3 只做本地 TinyML + VAD 切片，结果经 UDP 上报；所有云端复核
  由手机网关统一发起，避免 S3 固件耦合云端密钥与 TLS。
- **传输层折中**：S3 → 网关走 UDP（低延迟、无连接开销）；网关 → C3/VR 保留已验证的
  WebSocket（降风险）。UDP 端口默认 `9100`，避开系统保留的 `8088/8999/16000`。
- **C3 BLE 角色不变**：C3 主动连 S3 拿即时换脸，同时作为 WebSocket 客户端收网关的
  最终仲裁结果（判分 + 黄灯）。
- **降级**：云端复核超时/异常、或 S3 心跳超时 → 网关标 `degraded:true`，C3 亮顶部
  黄灯条并显示「本地模式」，VR 显示琥珀色横幅；恢复后自动熄灭。
- C3 无 PSRAM：UI 用矢量脸 + LVGL 局部刷新，不放位图。
- 无 API Key 时网关走 `MOCK_QWEN=1` 本地模拟，整条链路可离线联调。

## 仓库结构

```
shared/                 跨端共享协议（C 与 Python 双向一致）
  c/                    emotion_protocol / emo_ble / emo_json + host 单测
  python/               emotion_protocol.py + 单测
  protocol/README.md    协议 v2 完整规范
s3-firmware/            M5StickS3 参考固件（参考实现，需 ESP-IDF 编译）
  main/audio_bsp        ES8311 codec 适配（覆盖弱符号）
  main/dsp/vad          可移植 C VAD（host 可测）
c3-firmware/            AI Passport 参考固件
  main/game             可移植 C 游戏引擎（host 可测）
  main/storage_codec    统计序列化（host 可测）+ storage(NVS)
  main/ui_face          LVGL 矢量脸 + 分情绪准确度条
  main/bsp_display      ST7789 + esp_lvgl_port 显示适配
  main/buttons          三键驱动（长按 OK = BACK）
  main/ble_central      NimBLE Central → S3
  main/ws_client        WebSocket → 网关事件通道
  main/app_main         状态机 / BLE↔WS 融合 / 判分
phone-gateway/          Python FastAPI 网关 + Qwen 实时会话 + mock
  app/                  udp_server.py(收S3 UDP) / arbitrator.py(快慢仲裁) / hub.py / main.py / qwen_client.py
  scripts/              simulate_s3 / simulate_c3 / e2e_mock / simulate_s3_udp
vr-client/              Stage 4：Three.js/WebXR VR 客户端（收 role=vr 事件）
tools/idf_build.sh      一键构建 S3 / C3 固件
Makefile                host 端 C 单测入口
```

## Stage 4 · VR 客户端

[`vr-client/index.html`](file:///workspace/vr-client/index.html) 是一个自包含的
Three.js/WebXR 页面（无需构建），连接网关 `role=vr` 通道：

- 情绪事件驱动头像表情（7 类）+ 道具变色/脉动，HUD 显示置信度、分数、连击、
  转写文本与**情绪来源**（S3 本地 / 云端 / 仲裁确认）；
- 情绪事件触发 **蝴蝶特效**（HUD-only 也可见，不依赖 WebGL），点击蝴蝶或 3D 区域
  回传 `score` 击中给网关；
- 收到 `degraded:true` 时顶部显示琥珀色「本地模式」横幅，恢复后自动消失；
- 支持 Quest Browser 的 **WebXR 沉浸模式**（右上角「进入 VR」），桌面浏览器
  可直接预览；
- 无网关时按 **1–7** 可在本地预览 7 种表情（同时验证蝴蝶/来源标签渲染）。

```bash
# 终端 1：起网关（mock 模式，无 Key 也能跑）
cd phone-gateway && MOCK_QWEN=1 python -m app.main

# 终端 2：托管 VR 页面
python3 -m http.server 8899 --directory vr-client
# 浏览器打开 http://localhost:8899/
# 若网关不在 localhost:8000，可加参数：
#   http://localhost:8899/?host=192.168.43.1&port=8000&session=default

# 终端 3：注入一条情绪，VR 应立刻换脸
curl -X POST "http://localhost:8000/api/v1/mock/emotion?emotion=happy&confidence=0.92&transcript=你好"
```

## 快速开始（本机，无需硬件）

```bash
# 1. 所有可在本机验证的 C 单测（game / vad / ble / json / storage_codec）
make test

# 2. 网关 Python 单测（含协议一致性）
pip install -r phone-gateway/requirements.txt
PYTHONPATH=phone-gateway:shared/python python3 -m pytest -q phone-gateway/tests shared/python/tests

# 3. 端到端冒烟：起网关(MOCK_QWEN) → 发正弦音频 → 收情绪事件
cd phone-gateway && python scripts/e2e_mock.py
#   预期末尾打印：PASS: emotion=<emo> confidence=0.8
```

单独跑模拟器（网关已在运行时）：

```bash
python phone-gateway/scripts/simulate_c3.py          # 终端 1：收事件
python phone-gateway/scripts/simulate_s3.py          # 终端 2：发音频
```

## 运行手机网关

```bash
cp phone-gateway/.env.example phone-gateway/.env     # 填 DASHSCOPE_API_KEY / BASE_URL
cd phone-gateway
python -m app.main                                   # 默认 0.0.0.0:8000（HTTP/WS）+ 0.0.0.0:9100（UDP）
```

关键环境变量（见 `phone-gateway/.env.example`）：

| 变量 | 默认 | 说明 |
|------|------|------|
| `UDP_HOST` / `UDP_PORT` | `0.0.0.0` / `9100` | S3 → 网关 UDP 上报监听地址（避开 8088/8999/16000） |
| `ARBITRATION_TIMEOUT_MS` | `6000` | 云端复核超时，超时降级用 S3 结果 |
| `HEARTBEAT_TIMEOUT_MS` | `6000` | S3 超过该时长无上报 → 判定离线（C3/VR 亮降级） |
| `MOCK_QWEN` | `1` | 无 Key 时走本地模拟情绪（按音频字节数轮转） |

- 没有 API Key 或 `MOCK_QWEN=1` 时走本地模拟情绪（按音频字节数轮转，便于测不同表情）。
- 真机联调：S3 的 `CONFIG_S3_EMO_GATEWAY_HOST` / `CONFIG_S3_EMO_UDP_PORT` 指向手机热点
  IP:9100；C3 的 `CONFIG_C3_EMO_WS_BASE_URI` 指向 `ws://<手机IP>:8000`；三端
  `*_WS_SESSION` 一致。

### S3 → 网关 端到端模拟（无硬件）

```bash
# 终端 1：起网关
cd phone-gateway && MOCK_QWEN=1 python -m uvicorn app.main:app --host 127.0.0.1 --port 8000

# 终端 2：模拟一台 S3（UDP 发 label/音频/心跳），同时挂 C3/VR 两个 WS 客户端
PYTHONPATH=phone-gateway:shared/python python phone-gateway/scripts/simulate_s3_udp.py
# 预期：VR 先收到 source=s3 的快结果，再收到 source=arbitrated/cloud 的最终结果；
#       C3 只收到最终仲裁结果。mock 云端按音频字节数返回情绪，可观察 confirm/correction。
```

## 固件编译烧录（需真正的 ESP-IDF 5.x）

> **重要：Arduino 的「esp32 开发包」≠ ESP-IDF。** Arduino 里那份是
> `arduino-esp32` 核心，自带 ESP-IDF 库但没有 `idf.py`，也打不开本仓库这种
> `idf_component_register` 的 CMake 工程。要编译固件，需安装 **ESP-IDF 本体**
> （[ESP-IDF 安装器](https://dl.espressif.com/dl/esp-idf/) 或 VS Code 的
> Espressif IDF 扩展），然后先 `source export.sh` 再 `idf.py`。
> 验证是否装对：终端能跑出 `idf.py --version` 且打印 `ESP-IDF v5.x`。

推荐用随仓库脚本（自动 `source` + 首次 `set-target` + `build`）：

```bash
./tools/idf_build.sh c3                 # 构建 C3
./tools/idf_build.sh s3                 # 构建 S3
./tools/idf_build.sh c3 flash monitor   # 额外参数透传给 idf.py
```

等价的纯手动步骤：

```bash
# 0. 每个新终端都要先激活 IDF 环境（路径按你的安装改）
. "$HOME/esp/esp-idf/export.sh"      # Windows: %IDF_PATH%\export.bat
idf.py --version                     # 应显示 ESP-IDF v5.x

# 1. S3 (M5StickS3, ESP32-S3, 8MB PSRAM)
cd s3-firmware
idf.py set-target esp32s3
idf.py menuconfig        # S3 Emotion Firmware：Wi-Fi、网关地址、I2S/I2C/PA 引脚
idf.py build
idf.py -p /dev/ttyUSB0 flash monitor

# 2. C3 (AI Passport, ESP32-C3, 无 PSRAM)
cd ../c3-firmware
idf.py set-target esp32c3
idf.py menuconfig        # C3 Emotion Firmware：Wi-Fi、网关地址、LCD/按键引脚
idf.py build
idf.py -p /dev/ttyUSB1 flash monitor
```

常见报错定位：

| 现象 | 原因 / 处理 |
|------|------|
| `idf.py: command not found` | 没 `source export.sh`；或只装了 Arduino 核心，需另装 ESP-IDF 本体 |
| `Failed to resolve component 'esp_lvgl_port'` | 首次构建需联网拉 managed 组件；检查 `main/idf_component.yml` |
| `Failed to resolve component 'es8311'` | 同上，S3 的 `idf_component.yml` 依赖 `espressif/es8311` |
| `CONFIG_C3_EMO_LCD_*` 未定义 | 没跑 `idf.py set-target`/`menuconfig`，`sdkconfig` 还没生成 |
| 编译通过但屏幕黑白/花屏 | 调 `bsp_display.c` 的 `swap_xy/mirror_*/invert_color` |

固件参考实现已完成 **ESP-IDF v5.2.2 实测编译**（两板均生成 `.bin`）：

| 目标 | 产物 | 大小 | 剩余空间 |
|------|------|------|------|
| C3 (`esp32c3`) | `c3-firmware/build/c3_emo_firmware.bin` | ~1.33 MB | 9% |
| S3 (`esp32s3`) | `s3-firmware/build/s3_emo_firmware.bin` | ~1.03 MB | 30% |

构建依赖（`main/idf_component.yml` 自动拉取）：`lvgl`、`esp_lvgl_port`、
`esp_websocket_client`（IDF 5.2 起移出内核，需作为托管组件）、`es8311`。
板级适配层（`bsp_display.c` ST7789+LVGL、`buttons.c` 三键、
`s3-firmware/main/audio_bsp.c` ES8311 codec）已按 Kconfig 引脚写好，换板只改
`menuconfig`。可移植部分（game / vad / 协议 / 存储序列化 / JSON 解析）另用
`make test` 验证。

## 引脚 / BSP 对照（Kconfig 可改，默认值以实际丝印为准）

| 板 | 外设 | 默认引脚（Kconfig） | 适配文件 |
|----|------|------|------|
| S3 | I2S MIC (ES8311) | BCLK=18, WS=17, DIN=15, MCLK=16 | `audio_capture.c` |
| S3 | ES8311 控制 I2C | SDA=47, SCL=48, 地址 0x18 | `audio_bsp.c`（`es8311` 组件） |
| S3 | 喇叭 PA 使能 | -1（仅麦克风时不接） | `audio_bsp.c` `CONFIG_S3_EMO_PA_GPIO` |
| S3 | Wi-Fi / BLE | — | 首次 START 才开 Wi-Fi 上传，BLE 常开 |
| C3 | LCD (ST7789 240×320 SPI) | SCLK=4, MOSI=6, DC=5, RST=8, CS=9, BL=7 | `bsp_display.c`（`esp_lvgl_port`） |
| C3 | 按键 | UP=1, DOWN=2, OK=3（长按 OK = BACK） | `buttons.c` → `app_on_button()` |
| C3 | Wi-Fi / BLE | — | 启动即连网关，BLE central 扫描 "S3-EMO" |

C3 无 PSRAM：显示用单缓冲、局部刷新；实物方向/颜色不对时改
`bsp_display.c` 的 `swap_xy` / `mirror_*` / `invert_color`。

## 数据融合与判分

- 一轮开始：C3 发 `BLE START` → S3 录音（VAD 截断，≤4s）→ 本地 SER。
- S3 本地情绪经 BLE → C3 **立即换脸**（不判分）；同时经 UDP 把 label + 音频上报手机网关。
- 网关收 label → 立即把快结果推给 VR（蝴蝶）；收 `audio_end` → 调 Qwen 云端复核 → 仲裁：
  一致确认 / 不一致修正 / 超时降级（`degraded:true`，用 S3 结果）。
- 网关最终仲裁结果经 WebSocket 到 C3 → **权威判分**，取消兜底定时器；
  `degraded:true` 时 C3 亮顶部黄灯，仍按 S3 结果判分。
- `CONFIG_C3_EMO_FALLBACK_MS`（默认 1500ms）内没等到网关结果 → 用 BLE 本地结果判分；都没有 → 记超时未命中。
- 得分 = `(100 + 50·conf/100 + 速度加分) × (100 + 连击×10)/100`；guess 模式看玩家选择是否等于答案，free 模式不计分只统计分布。
- 结算：`emo_game_stats_apply` 写入长期统计 → NVS（带 magic/version/fletcher16 校验），更新最高分。

## 协议

见 [shared/protocol/README.md](file:///workspace/shared/protocol/README.md)：
- 音频帧：12 字节头 + PCM，二进制走 Wi-Fi。
- 情绪/控制：BLE 8 字节事件包 / 4 字节命令包；网关事件通道走 JSON（`v=2`）。
