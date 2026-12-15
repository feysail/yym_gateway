'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EmbeddedMqttBroker } = require('./lib/mqtt_broker');
const { decodeSensorData } = require('./lib/sensor_decoder');
const { RgbControllerManager, execGatewayCgi, parseHexString } = require('./lib/rgb_controller');

const CONFIG = {
  gatewayIp: process.env.GATEWAY_IP || '192.168.12.1',
  hostIp: process.env.HOST_IP || '192.168.12.143',
  mqttPort: parseInt(process.env.MQTT_PORT || '1883', 10),
  webPort: parseInt(process.env.WEB_PORT || '8090', 10),
  rgbTcpPort: parseInt(process.env.RGB_TCP_PORT || '8899', 10),
  gatewayAuth: process.env.GATEWAY_AUTH || 'admin:admin',
  uid: process.env.GATEWAY_UID || '20240909370011',
  port1883OccupiedByExternal: false,
};

const PUBLIC_DIR = path.join(__dirname, 'public');

function deriveChannelUid(baseUid, ch) {
  const s = String(baseUid || CONFIG.uid);
  if (Number(ch) === 2) return '9' + s.slice(1);
  if (Number(ch) === 3) return '8' + s.slice(1);
  return s;
}

function channelFromUid(uid, baseUid) {
  const s = String(uid || '');
  if (!s) return 1;
  if (s.startsWith('9')) return 2;
  if (s.startsWith('8')) return 3;
  if (baseUid && s === baseUid) return 1;
  return 1;
}

function emptyChannelState(ch) {
  return {
    channel: ch,
    uid: deriveChannelUid(CONFIG.uid, ch),
    onoff: 0,
    dim: 0,
    code: 0,
    U: '0.0',
    I: '0.0000',
    P: '0.0',
    wALL: '0.0000',
    PF: '0.000',
    hz: '0.00',
    temp: '0.0',
    co2: '0.0000',
    schedule: { num: 0, week: 127, mode: [], hour: [], min: [], act: [], dim: [] },
    lastUpdated: null,
  };
}

const APP_STATE = {
  gateway: {
    connected: false,
    uid: CONFIG.uid,
    autoDetectedUid: null,
    remoteIp: null,
    subscribedTopics: [],
    connectedAt: null,
    lastSeenAt: null,
    lastTelemetryAt: null,
    lat: '9.02497',
    lnt: '38.74689',
    zone: '3',
    heartbeat: '60',
  },
  channels: {
    1: emptyChannelState(1),
    2: emptyChannelState(2),
    3: emptyChannelState(3),
  },
  dc: {
    rail12v: { state: false, U: '0.000', I: '0.000' },
    rail24v: { state: false, U: '0.000', I: '0.000' },
  },
  sensor: {
    devAddr: 255,
    regAddr: '0001',
    len: 10,
    autoPoll: false,
    intervalSec: 5,
    lastQueryAt: null,
    lastReplyAt: null,
    rawHex: '',
    metrics: {},
    registers: [],
    history: [],
  },
  logs: [],
};

const sseClients = new Set();
let autoPollTimer = null;
let sensorReplyTimer = null;
let primeTimer = null;

function broadcastSse(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (!res.writableEnded) {
      res.write(payload);
    }
  }
}

function appendLog(entry) {
  const item = {
    id: Date.now() + '-' + Math.random().toString(16).slice(2, 6),
    time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
    timestamp: Date.now(),
    ...entry,
  };
  APP_STATE.logs.unshift(item);
  if (APP_STATE.logs.length > 80) APP_STATE.logs.pop();
  broadcastSse('log', item);
}

function getTargetUid() {
  return APP_STATE.gateway.uid || CONFIG.uid;
}

function updateChannelUids(baseUid) {
  APP_STATE.channels[1].uid = deriveChannelUid(baseUid, 1);
  APP_STATE.channels[2].uid = deriveChannelUid(baseUid, 2);
  APP_STATE.channels[3].uid = deriveChannelUid(baseUid, 3);
}

const broker = new EmbeddedMqttBroker({ host: '0.0.0.0', port: CONFIG.mqttPort });

function publishToGateway(payloadObj, logMeta = {}) {
  const uid = getTargetUid();
  const topic = `$s2d/mcu3/push/${uid}`;
  const jsonStr = JSON.stringify(payloadObj);
  const delivered = broker.publish(topic, jsonStr);
  appendLog({
    module: logMeta.module || 'MQTT',
    direction: 'TX',
    topic,
    delivered,
    summary: logMeta.summary || `Opcode ${payloadObj.opcode} -> ${topic}`,
    payload: payloadObj,
  });
  return { topic, delivered, payload: payloadObj };
}

const rgbController = new RgbControllerManager({
  getConfig: () => ({ ...CONFIG }),
  sendModbusWrite: (opts) => {
    publishToGateway(
      {
        opcode: 99,
        devAddr: opts.devAddr,
        fcode: opts.fcode,
        regAddr: opts.regAddr,
        len: opts.len,
        rsData: opts.rsData,
      },
      { module: 'RGB', summary: `Opcode 99 FC16 -> RGB Modbus @0x${opts.regAddr}` }
    );
  },
  onUpdate: (rgbState, logEntry) => {
    if (logEntry) appendLog(logEntry);
    broadcastSse('rgb', rgbState);
  },
});

function handleGatewayUplink(topic, rawPayload) {
  let msg;
  try {
    msg = JSON.parse(rawPayload);
  } catch (_e) {
    appendLog({ module: 'MQTT', direction: 'RX', topic, summary: rawPayload.slice(0, 120) });
    return;
  }

  const nowIso = new Date().toISOString();
  APP_STATE.gateway.lastSeenAt = nowIso;

  // Auto-adopt base UID from Opcode 201 or 89 if it starts with '2' and matches 14 digits
  if (typeof msg.uid === 'string' && msg.uid.length === 14 && msg.uid.startsWith('2')) {
    if (APP_STATE.gateway.autoDetectedUid !== msg.uid) {
      APP_STATE.gateway.autoDetectedUid = msg.uid;
      APP_STATE.gateway.uid = msg.uid;
      CONFIG.uid = msg.uid;
      updateChannelUids(msg.uid);
    }
  }

  if (msg.opcode === 201) {
    APP_STATE.gateway.lastTelemetryAt = nowIso;
    if (msg.lat) APP_STATE.gateway.lat = String(msg.lat);
    if (msg.lnt) APP_STATE.gateway.lnt = String(msg.lnt);
    if (msg.zone) APP_STATE.gateway.zone = String(msg.zone);
    if (msg.heartbeat) APP_STATE.gateway.heartbeat = String(msg.heartbeat);

    const ch = channelFromUid(msg.uid, getTargetUid());
    const target = APP_STATE.channels[ch];
    target.uid = msg.uid || target.uid;
    target.U = msg.U ?? target.U;
    target.I = msg.I ?? target.I;
    target.P = msg.P ?? target.P;
    target.wALL = msg.wALL ?? target.wALL;
    target.PF = msg.PF ?? target.PF;
    target.hz = msg.hz ?? target.hz;
    target.temp = msg.temp ?? target.temp;
    target.co2 = msg.co2 ?? target.co2;
    target.lastUpdated = nowIso;

    if (msg.data1) {
      target.onoff = Number(msg.data1.onoff) || 0;
      target.dim = msg.data1.dim !== undefined ? Number(msg.data1.dim) : target.onoff ? 100 : 0;
      target.code = Number(msg.data1.code) || 0;
    }
    if (msg.act) {
      target.schedule = msg.act;
    }
    if (msg.dc) {
      const u1 = parseFloat(msg.dc.U1 || '0');
      const u2 = parseFloat(msg.dc.U2 || '0');
      APP_STATE.dc.rail12v = { state: u1 > 5.0, U: String(msg.dc.U1 || '0.000'), I: String(msg.dc.I1 || '0.000') };
      APP_STATE.dc.rail24v = { state: u2 > 5.0, U: String(msg.dc.U2 || '0.000'), I: String(msg.dc.I2 || '0.000') };
    }

    appendLog({
      module: 'LAMP',
      direction: 'RX',
      topic,
      summary: `OP201 Ch${ch} (${target.uid}): ${target.onoff ? 'ON' : 'OFF'} dim=${target.dim}% | ${target.U}V ${target.I}A ${target.P}W`,
      payload: msg,
    });
    broadcastSse('state', buildFullState());
    return;
  }

  if (msg.opcode === 89) {
    const decoded = decodeSensorData(APP_STATE.sensor.regAddr, msg.rsData, APP_STATE.sensor.len);
    APP_STATE.sensor.lastReplyAt = nowIso;
    APP_STATE.sensor.rawHex = msg.rsData || '';
    APP_STATE.sensor.registers = decoded.registers;
    APP_STATE.sensor.metrics = { ...APP_STATE.sensor.metrics, ...decoded.metrics };

    const snap = {
      time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
      rawHex: msg.rsData,
      metrics: Object.fromEntries(Object.entries(decoded.metrics).map(([k, v]) => [k, v.formatted])),
    };
    APP_STATE.sensor.history.unshift(snap);
    if (APP_STATE.sensor.history.length > 25) APP_STATE.sensor.history.pop();

    appendLog({
      module: 'ENV',
      direction: 'RX',
      topic,
      summary: `OP89 Modbus Reply (${decoded.registers.length} regs): ${msg.rsData}`,
      payload: { raw: msg, decoded: snap.metrics },
    });
    broadcastSse('sensor', APP_STATE.sensor);
    broadcastSse('state', buildFullState());
    return;
  }

  if (msg.opcode === 202) {
    if (msg.data1) APP_STATE.channels[1].schedule = msg.data1;
    if (msg.data2) APP_STATE.channels[2].schedule = msg.data2;
    appendLog({
      module: 'LAMP',
      direction: 'RX',
      topic,
      summary: `OP202 Schedule Sync Ack from ${msg.uid}`,
      payload: msg,
    });
    broadcastSse('state', buildFullState());
    return;
  }

  appendLog({
    module: 'MQTT',
    direction: 'RX',
    topic,
    summary: `OP${msg.opcode || '?'} from ${msg.uid || 'gateway'}`,
    payload: msg,
  });
}

broker.on('clientConnect', ({ clientId, remoteIp }) => {
  APP_STATE.gateway.connected = true;
  APP_STATE.gateway.remoteIp = remoteIp;
  APP_STATE.gateway.connectedAt = new Date().toISOString();
  APP_STATE.gateway.lastSeenAt = new Date().toISOString();
  if (clientId && clientId.length === 14 && /^\d+$/.test(clientId)) {
    APP_STATE.gateway.autoDetectedUid = clientId;
    APP_STATE.gateway.uid = clientId;
    CONFIG.uid = clientId;
    updateChannelUids(clientId);
  }
  appendLog({
    module: 'BROKER',
    direction: 'SYS',
    summary: `Gateway connected from ${remoteIp} (ClientID: ${clientId || 'unknown'})`,
  });
  broadcastSse('state', buildFullState());
  // rcapp has just (re)started and configured the serial ports: set ttyS2 up for the RGB controller.
  clearTimeout(primeTimer);
  primeTimer = setTimeout(() => primeRgbSerialPort().catch(() => {}), 20000);
});

broker.on('subscribe', ({ clientId, topics }) => {
  APP_STATE.gateway.subscribedTopics = Array.from(new Set([...APP_STATE.gateway.subscribedTopics, ...topics]));
  for (const t of topics) {
    const m = t.match(/\$s2d\/mcu3\/push\/(\d{14})/);
    if (m) {
      APP_STATE.gateway.autoDetectedUid = m[1];
      APP_STATE.gateway.uid = m[1];
      CONFIG.uid = m[1];
      updateChannelUids(m[1]);
    }
  }
  appendLog({
    module: 'BROKER',
    direction: 'SYS',
    summary: `${clientId || 'Gateway'} subscribed: ${topics.join(', ')}`,
  });
  broadcastSse('state', buildFullState());
});

broker.on('clientDisconnect', ({ clientId, remoteIp }) => {
  const remaining = broker.getConnectedClients();
  APP_STATE.gateway.connected = remaining.length > 0;
  if (!APP_STATE.gateway.connected) {
    APP_STATE.gateway.subscribedTopics = [];
  }
  appendLog({
    module: 'BROKER',
    direction: 'SYS',
    summary: `Client disconnected (${clientId || remoteIp})`,
  });
  broadcastSse('state', buildFullState());
});

broker.on('publish', ({ topic, payload }) => {
  handleGatewayUplink(topic, payload);
});

broker.on('error', (err) => {
  appendLog({ module: 'BROKER', direction: 'ERR', summary: err.message });
});

function buildFullState() {
  return {
    config: { ...CONFIG },
    gateway: { ...APP_STATE.gateway, clients: broker.getConnectedClients() },
    channels: APP_STATE.channels,
    dc: APP_STATE.dc,
    sensor: APP_STATE.sensor,
    rgb: rgbController.getState(),
    logs: APP_STATE.logs.slice(0, 40),
  };
}

function pollSensorOnce(opts = {}) {
  const devAddr = opts.devAddr !== undefined ? parseInt(opts.devAddr, 10) : APP_STATE.sensor.devAddr;
  const fcode = opts.fcode !== undefined ? parseInt(opts.fcode, 10) : 3;
  const regAddr = String(opts.regAddr || APP_STATE.sensor.regAddr || '0001')
    .replace(/^0x/i, '')
    .toUpperCase()
    .padStart(4, '0');
  const len = Math.max(1, Math.min(32, parseInt(opts.len || APP_STATE.sensor.len || 10, 10)));

  APP_STATE.sensor.devAddr = devAddr;
  APP_STATE.sensor.regAddr = regAddr;
  APP_STATE.sensor.len = len;
  APP_STATE.sensor.lastQueryAt = new Date().toISOString();

  const sent = publishToGateway(
    { opcode: 99, devAddr, fcode, regAddr, len, rsData: '' },
    { module: 'ENV', summary: `OP99 Modbus Read Slave=${devAddr} FC=${fcode} Reg=0x${regAddr} Len=${len}` }
  );

  // The sensor sends nothing back for bad requests (manual sec. 5.2: treat >200 ms silence as failure),
  // so surface the silence instead of leaving the panel blank.
  if (sent.delivered > 0) {
    clearTimeout(sensorReplyTimer);
    const askedAt = Date.now();
    sensorReplyTimer = setTimeout(() => {
      const last = APP_STATE.sensor.lastReplyAt ? Date.parse(APP_STATE.sensor.lastReplyAt) : 0;
      if (last < askedAt) {
        appendLog({
          module: 'ENV',
          direction: 'ERR',
          summary: `No OP89 reply from sensor (slave ${devAddr}) within 3 s - check 12V rail, yellow->A / blue->B wiring, and that the RGB controller shares the bus at 9600 8N1`,
        });
      }
    }, 3000);
  }
  return sent;
}

function setAutoPoll(enabled, opts = {}) {
  if (autoPollTimer) {
    clearInterval(autoPollTimer);
    autoPollTimer = null;
  }
  const intervalSec = Math.max(2, Math.min(300, parseInt(opts.intervalSec || APP_STATE.sensor.intervalSec || 5, 10)));
  APP_STATE.sensor.autoPoll = Boolean(enabled);
  APP_STATE.sensor.intervalSec = intervalSec;
  if (opts.devAddr !== undefined) APP_STATE.sensor.devAddr = parseInt(opts.devAddr, 10);
  if (opts.regAddr) APP_STATE.sensor.regAddr = String(opts.regAddr).replace(/^0x/i, '').toUpperCase().padStart(4, '0');
  if (opts.len !== undefined) APP_STATE.sensor.len = parseInt(opts.len, 10);

  if (APP_STATE.sensor.autoPoll) {
    let offlineLogged = false;
    const tick = () => {
      if (broker.getConnectedClients().length === 0) {
        if (!offlineLogged) {
          offlineLogged = true;
          appendLog({ module: 'ENV', direction: 'ERR', summary: 'Auto-poll paused: gateway not connected to MQTT (resumes automatically)' });
        }
        return;
      }
      offlineLogged = false;
      pollSensorOnce();
    };
    tick();
    autoPollTimer = setInterval(tick, intervalSec * 1000);
  }
  broadcastSse('sensor', APP_STATE.sensor);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStatic(reqPath, res) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, buildFullState());
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(buildFullState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const body = await readJsonBody(req);

  if (pathname === '/api/config') {
    if (body.gatewayIp) CONFIG.gatewayIp = String(body.gatewayIp).trim();
    if (body.hostIp) CONFIG.hostIp = String(body.hostIp).trim();
    if (body.rgbTcpPort) CONFIG.rgbTcpPort = parseInt(body.rgbTcpPort, 10) || 8899;
    if (body.gatewayAuth) CONFIG.gatewayAuth = String(body.gatewayAuth).trim();
    if (body.uid && /^\d{14}$/.test(String(body.uid).trim())) {
      CONFIG.uid = String(body.uid).trim();
      APP_STATE.gateway.uid = CONFIG.uid;
      updateChannelUids(CONFIG.uid);
    }
    appendLog({ module: 'SYS', direction: 'CFG', summary: `Updated config: GW=${CONFIG.gatewayIp}, UID=${CONFIG.uid}` });
    broadcastSse('state', buildFullState());
    return sendJson(res, 200, { ok: true, config: CONFIG });
  }

  if (pathname === '/api/lamp') {
    const chInput = body.ch ?? 1;
    const state = String(body.state || 'on').toLowerCase();
    const dimReq = Math.max(10, Math.min(100, parseInt(body.dim ?? 100, 10)));
    const targets = chInput === 'all' ? [1, 2, 3] : [Math.max(1, Math.min(3, parseInt(chInput, 10) || 1))];

    const sent = [];
    for (const ch of targets) {
      const chUid = deriveChannelUid(getTargetUid(), ch);
      let act = 0;
      let dim = 0;
      if (state === 'on') {
        act = 1;
        dim = 100;
      } else if (state === 'dim') {
        act = ch === 3 ? 1 : 71; // Ch3 is direct switched relay per datasheet
        dim = ch === 3 ? 100 : dimReq;
      }
      const payload = { opcode: 101, uid: chUid, act, dim };
      sent.push(publishToGateway(payload, { module: 'LAMP', summary: `OP101 Ch${ch} (${chUid}) -> ${state.toUpperCase()} dim=${dim}%` }));
      APP_STATE.channels[ch].onoff = act === 0 ? 0 : 1;
      APP_STATE.channels[ch].dim = dim;
    }
    broadcastSse('state', buildFullState());
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/dc') {
    const rail = body.rail === 2 || body.rail === '24v' ? 2 : 1;
    const on = body.state === 'on' || body.state === true || body.act === 1;
    const payload = { opcode: 103, uid: getTargetUid(), act: on ? 1 : 0, num: rail };
    const sent = publishToGateway(payload, {
      module: 'DC',
      summary: `OP103 ${rail === 1 ? '12V' : '24V'} DC Rail -> ${on ? 'ON' : 'OFF'}`,
    });
    if (rail === 1) APP_STATE.dc.rail12v.state = on;
    else APP_STATE.dc.rail24v.state = on;
    broadcastSse('state', buildFullState());
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/schedule') {
    const ch = Math.max(1, Math.min(3, parseInt(body.ch || 1, 10)));
    const chUid = deriveChannelUid(getTargetUid(), ch);
    if (body.clear) {
      const payload = { opcode: 102, uid: chUid, num: 0, week: 0, data: [] };
      const sent = publishToGateway(payload, { module: 'SCHED', summary: `OP102 Clear schedules on Ch${ch}` });
      return sendJson(res, 200, { ok: true, sent });
    }
    const tasks = Array.isArray(body.tasks) ? body.tasks.slice(0, 6) : [];
    const normalized = tasks.map((t) => ({
      mode: parseInt(t.mode ?? 0, 10),
      hour: Math.max(0, Math.min(23, parseInt(t.hour ?? 0, 10))),
      min: Math.max(0, Math.min(59, parseInt(t.min ?? 0, 10))),
      onoff: parseInt(t.onoff ?? 1, 10),
      dimmer: Math.max(0, Math.min(100, parseInt(t.dimmer ?? 100, 10))),
    }));
    const payload = {
      opcode: 102,
      uid: chUid,
      num: normalized.length,
      week: parseInt(body.week ?? 127, 10),
      data: normalized,
    };
    const sent = publishToGateway(payload, {
      module: 'SCHED',
      summary: `OP102 Set ${normalized.length} task(s) on Ch${ch} (${chUid})`,
    });
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/location') {
    const lat = parseFloat(body.lat ?? 9.02497);
    const lon = parseFloat(body.lon ?? 38.74689);
    const tz = parseInt(body.timezone ?? 3, 10);
    const payload = { opcode: 113, uid: getTargetUid(), location: `#${lat}#${lon}#${tz}#` };
    const sent = publishToGateway(payload, { module: 'SYS', summary: `OP113 Location ${payload.location}` });
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/clear-energy') {
    const payload = { opcode: 114, uid: getTargetUid() };
    const sent = publishToGateway(payload, { module: 'LAMP', summary: `OP114 Clear energy counter` });
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/sensor/poll') {
    const sent = pollSensorOnce(body);
    broadcastSse('sensor', APP_STATE.sensor);
    return sendJson(res, 200, { ok: true, sent });
  }

  if (pathname === '/api/sensor/autopoll') {
    setAutoPoll(Boolean(body.enabled), body);
    return sendJson(res, 200, { ok: true, sensor: APP_STATE.sensor });
  }

  if (pathname === '/api/rgb/color') {
    const result = await rgbController.setColor(body);
    return sendJson(res, 200, { ok: true, rgb: rgbController.getState(), result });
  }

  if (pathname === '/api/rgb/channel') {
    const result = await rgbController.setSingleChannel(body.channel, body.value, body.addr);
    return sendJson(res, 200, { ok: true, rgb: rgbController.getState(), result });
  }

  if (pathname === '/api/rgb/effect') {
    const result = await rgbController.setEffect(body.effect);
    return sendJson(res, 200, { ok: true, rgb: rgbController.getState(), result });
  }

  if (pathname === '/api/rgb/raw') {
    rgbController.stopEffect();
    const buf = parseHexString(body.hex);
    const result = await rgbController.transmitBinary(buf, body.transport);
    return sendJson(res, 200, { ok: true, rgb: rgbController.getState(), result });
  }

  if (pathname === '/api/gateway/sync-clock') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dtStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const cmd = `{ date -s "${dtStr}"; /userSpace/bin/ds1307 1 1 0 2>/dev/null; date; }`;
    const output = await execGatewayCgi(CONFIG.gatewayIp, CONFIG.gatewayAuth, cmd, 3000, true);
    appendLog({ module: 'SYS', direction: 'TX', summary: `Gateway Clock Synced -> ${dtStr}` });
    return sendJson(res, 200, { ok: true, date: dtStr, output });
  }

  if (pathname === '/api/gateway/point-here') {
    const result = await pointGatewayToSelf(true);
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (pathname === '/api/gateway/start-rgb-bridge') {
    const primed = await primeRgbSerialPort();
    return sendJson(res, 200, { ok: true, port: CONFIG.rgbTcpPort, primed });
  }

  if (pathname === '/api/diagnose') {
    const result = await runDiagnostics();
    return sendJson(res, 200, { ok: true, ...result });
  }

  return sendJson(res, 404, { error: 'Unknown API endpoint' });
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (parsed.pathname.startsWith('/api/')) {
      await handleApi(req, res, parsed.pathname);
    } else {
      serveStatic(parsed.pathname, res);
    }
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

function isTcpPortOpen(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * One-time RS485-2 (/dev/ttyS2) port setup for the RGB controller.
 * Found on hardware: rcapp leaves ttyS2 in a state where printf-written frames reach the wire but the
 * WE-10x controller ignores them. Opening the port once through the gateway's own ser2net_s2 (raw 9600
 * 8N1) corrects it, and the setting persists for rcapp's Env Sensor reads. ser2net must then be stopped:
 * while it runs it keeps ttyS2 open and swallows the sensor's replies. Re-run after rcapp restarts.
 */
async function primeRgbSerialPort() {
  const port = CONFIG.rgbTcpPort;
  const conf = `${port}:raw:0:/dev/ttyS2:9600 8DATABITS NONE 1STOPBIT`;
  const run = (cmd) => execGatewayCgi(CONFIG.gatewayIp, CONFIG.gatewayAuth, cmd, 5000, true).catch(() => '');
  let primed = false;
  try {
    await run('{ killall ser2net_s2 2>/dev/null; }');
    await run(`{ ser2net_s2 -C '${conf}'; }`);
    await new Promise((r) => setTimeout(r, 800));
    await new Promise((resolve) => {
      const sock = net.connect(port, CONFIG.gatewayIp, () => {
        sock.write(Buffer.from([0xa5, 0x03, 0x00, 0xa0, 0xee, 0x5a])); // harmless RGB status query
        primed = true;
        setTimeout(() => sock.end(), 350);
      });
      sock.setTimeout(2500, () => sock.destroy());
      sock.on('close', resolve);
      sock.on('error', () => {});
    });
  } finally {
    await run('{ killall ser2net_s2 2>/dev/null; }');
  }
  appendLog({
    module: 'RGB',
    direction: primed ? 'SYS' : 'ERR',
    summary: primed
      ? 'RS485-2 port prepared for the RGB controller (ser2net used once, then stopped)'
      : 'RS485-2 port setup failed (ser2net did not accept a connection)',
  });
  return primed;
}

/**
 * One-click health check covering every hop: MQTT session, gateway web shell,
 * RGB TCP bridge, rcapp process and the shared RS485-2 port (/dev/ttyS2).
 */
async function runDiagnostics() {
  const checks = [];
  const clients = broker.getConnectedClients();
  checks.push({
    name: 'Gateway MQTT session',
    ok: clients.length > 0,
    detail: clients.length
      ? `connected from ${APP_STATE.gateway.remoteIp} (UID ${getTargetUid()})`
      : `no client on ${CONFIG.hostIp}:${CONFIG.mqttPort}; last seen ${APP_STATE.gateway.lastSeenAt || 'never'}`,
  });

  const httpOk = await isTcpPortOpen(CONFIG.gatewayIp, 80, 1500);
  checks.push({
    name: 'Gateway HTTP (/apply.cgi)',
    ok: httpOk,
    detail: httpOk ? `${CONFIG.gatewayIp}:80 reachable` : `${CONFIG.gatewayIp}:80 unreachable - check Ethernet cable, gateway power and PC IP (${CONFIG.hostIp})`,
  });

  const bridgeOk = await isTcpPortOpen(CONFIG.gatewayIp, CONFIG.rgbTcpPort, 1200);
  checks.push({
    name: 'RGB TCP bridge',
    ok: bridgeOk || httpOk,
    detail: bridgeOk ? `port ${CONFIG.rgbTcpPort} open` : httpOk ? `port ${CONFIG.rgbTcpPort} closed - RGB uses /apply.cgi fallback (OK)` : 'no path to RS485 bus',
  });

  const s = APP_STATE.sensor;
  checks.push({
    name: 'Env sensor replies (OP89)',
    ok: Boolean(s.lastReplyAt),
    detail: s.lastReplyAt
      ? `last reply ${s.lastReplyAt}`
      : `no reply yet (last query ${s.lastQueryAt || 'never'}) - needs 12V rail ON, yellow=A / blue=B, slave ${s.devAddr}`,
  });

  checks.push({
    name: '12V sensor rail',
    ok: APP_STATE.dc.rail12v.state,
    detail: `${APP_STATE.dc.rail12v.U} V`,
  });

  let gatewayShell = null;
  if (httpOk) {
    try {
      gatewayShell = await execGatewayCgi(
        CONFIG.gatewayIp,
        CONFIG.gatewayAuth,
        `{ ps | grep -E 'rcapp|nc -l' | grep -v grep; ls -l /dev/ttyS2; }`,
        4000,
        true
      );
      gatewayShell = gatewayShell.replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').trim();
      checks.push({ name: 'rcapp running', ok: /rcapp/.test(gatewayShell), detail: /rcapp/.test(gatewayShell) ? 'yes' : 'rcapp process not found' });
    } catch (err) {
      gatewayShell = `shell probe failed: ${err.message}`;
    }
  }

  appendLog({
    module: 'SYS',
    direction: 'SYS',
    summary: 'Diagnose: ' + checks.map((c) => `${c.ok ? 'OK' : 'FAIL'} ${c.name}`).join(' | '),
  });
  return { checks, gatewayShell };
}

/**
 * Check if a local TCP port already has an active listener (prevents Windows
 * SO_REUSEADDR dual-bind silent black hole when Docker EMQX already holds 1883).
 */
function isLocalPortAccepting(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (busy) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(busy);
    };
    sock.setTimeout(350);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.connect(port, '127.0.0.1');
  });
}

/**
 * Inspect gateway via HTTP /apply.cgi to detect its real UID and point rcapp221126
 * straight to this server's Host IP & MQTT port (bypassing EMQX).
 */
async function pointGatewayToSelf(forceRestart = false) {
  const probeCmd = `{ ps | grep rcapp; grep kaiji.sh /etc/storage/started_script.sh; }`;
  const out = await execGatewayCgi(CONFIG.gatewayIp, CONFIG.gatewayAuth, probeCmd, 2500, true);

  let detectedUid = null;
  let currentIp = null;
  let currentPort = null;

  const kaijiMatch = out.match(/kaiji\.sh\s+\S+\s+(\d+\.\d+\.\d+\.\d+)\s+(\d{14})\s+\d+\s+\d+\s+\d+\s+(\d+)/);
  if (kaijiMatch) {
    currentIp = kaijiMatch[1];
    detectedUid = kaijiMatch[2];
    currentPort = parseInt(kaijiMatch[3], 10);
  } else {
    const rcappMatch = out.match(/rcapp\S*\s+(\d{14})\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)/);
    if (rcappMatch) {
      detectedUid = rcappMatch[1];
      currentIp = rcappMatch[2];
      currentPort = parseInt(rcappMatch[3], 10);
    }
  }

  if (detectedUid) {
    CONFIG.uid = detectedUid;
    APP_STATE.gateway.uid = detectedUid;
    APP_STATE.gateway.autoDetectedUid = detectedUid;
    updateChannelUids(detectedUid);
    broadcastSse('state', buildFullState());
  }

  const uidToUse = detectedUid || getTargetUid();
  const needsRedirect = forceRestart || currentIp !== CONFIG.hostIp || currentPort !== CONFIG.mqttPort;
  if (needsRedirect) {
    // Padavan /apply.cgi has a SystemCmd length limit and a single-threaded httpd, and it appends its
    // own "> console-log", which overrides a redirect on the last command - so every file write is
    // wrapped in { ...; } and the boot line avoids "2>&1" (verified to be dropped on this gateway).
    const steps = [
      `sed -i '/kaiji.sh/d' /etc/storage/started_script.sh`,
      `{ echo 'cd / && /userSpace/bin/kaiji.sh 0.0.0.0 ${CONFIG.hostIp} ${uidToUse} 1 1 30 ${CONFIG.mqttPort} &' > /tmp/kaiji_line; }`,
      `{ cat /tmp/kaiji_line >> /etc/storage/started_script.sh; }`,
      `{ cp -f /etc/storage/started_script.sh /userSpace/bin/started_script.sh; mtd_storage.sh save; }`,
      `sed -i 's/999999999/1/g' /userSpace/bin/kaiji.sh; sed -i 's/==/=/g' /userSpace/bin/kaiji.sh`,
      'killall -9 watch.sh rcapp221126 kaiji.sh 2>/dev/null',
      `cd / && ./userSpace/bin/kaiji.sh 0.0.0.0 ${CONFIG.hostIp} ${uidToUse} 1 1 30 ${CONFIG.mqttPort} >/dev/null 2>&1 &`,
    ];
    for (const cmd of steps) {
      await execGatewayCgi(CONFIG.gatewayIp, CONFIG.gatewayAuth, cmd, 5000, true);
      await new Promise((r) => setTimeout(r, 200));
    }
    appendLog({
      module: 'SYS',
      direction: 'TX',
      summary: `Redirected gateway ${CONFIG.gatewayIp} (UID ${uidToUse}) -> ${CONFIG.hostIp}:${CONFIG.mqttPort} (Direct No-EMQX)`,
    });
  }
  return { uid: uidToUse, redirected: needsRedirect, mqttPort: CONFIG.mqttPort };
}

async function startServers() {
  if (!process.env.MQTT_PORT) {
    const busy1883 = await isLocalPortAccepting(1883);
    if (busy1883) {
      CONFIG.port1883OccupiedByExternal = true;
      CONFIG.mqttPort = 1884;
      broker.port = 1884;
      console.log('[MQTT] Port 1883 is already in use (e.g. Docker EMQX). Using dedicated port 1884 so gateway bypasses EMQX cleanly!');
    }
  }

  try {
    const boundMqttPort = await broker.start();
    CONFIG.mqttPort = boundMqttPort;
    console.log(`[MQTT] Embedded Broker listening on 0.0.0.0:${boundMqttPort} (No EMQX required!)`);
    console.log(`[MQTT] Host IP ${CONFIG.hostIp}:${boundMqttPort} <-> Gateway IP ${CONFIG.gatewayIp}`);
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`[MQTT ERROR] Port ${CONFIG.mqttPort} is already in use. Stop the conflicting process or set MQTT_PORT.`);
    } else {
      console.error('[MQTT ERROR]', err.message);
    }
    process.exit(1);
  }

  httpServer.listen(CONFIG.webPort, '0.0.0.0', () => {
    console.log(`[WEB] SmartPole 3-Module Dashboard LIVE -> http://localhost:${CONFIG.webPort}/`);
  });

  // Auto-detect gateway UID & switch it to our direct embedded MQTT port if needed
  pointGatewayToSelf(false).catch((err) => {
    appendLog({
      module: 'SYS',
      direction: 'ERR',
      summary: `Auto-discovery skipped (${err.message}). Click 'Connect Gateway to Hub' once ${CONFIG.gatewayIp} is plugged in.`,
    });
  });
}

if (require.main === module) {
  startServers();
}

module.exports = {
  APP_STATE,
  CONFIG,
  broker,
  buildFullState,
  httpServer,
  pollSensorOnce,
  publishToGateway,
  rgbController,
  setAutoPoll,
  primeRgbSerialPort,
  startServers,
};
