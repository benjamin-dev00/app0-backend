// tts.js
require("dotenv").config({ path: [".env.local", ".env"] });
const WebSocket = require("ws");
const { v4: uuidv4 } = require("uuid");

const VOLC_HOST = "wss://openspeech.bytedance.com/api/v3/tts/bidirection";
const VOLC_API_KEY = process.env.DOUBAO_API;
const VOLC_APP_ID = process.env.DOUBAO_APP_ID;
const RESOURCE_ID = "seed-tts-2.0"; 
const MODEL_VERSION = "seed-tts-2.0-standard";
const SPEAKER_ID = "zh_male_m191_uranus_bigtts"; 

// ==========================================
// 2. 二进制协议常量与打包/解包工具
// ==========================================
const MsgType = { 
  FullClientRequest: 1, 
  FullServerResponse: 9,
  AudioOnlyServer: 11, 
  Error: 15 
};

const EventType = {
  StartConnection: 1,
  FinishConnection: 2,
  ConnectionStarted: 50,
  ConnectionFinished: 52,
  StartSession: 100,
  FinishSession: 102,
  SessionStarted: 150,
  SessionFinished: 152,
  TaskRequest: 200,
  TTSSentenceStart: 350,
  TTSSentenceEnd: 351,
  TTSResponse: 352,
};

// 辅助函数：根据 value 获取 key 的名字用于打印
function getObjKey(obj, val) {
  return Object.keys(obj).find(k => obj[k] === val) || val;
}

function buildMessage({ msgType, flag, event, sessionId, payload }) {
  const payloadBuffer = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "{}", "utf-8");

  const header = Buffer.alloc(4);
  header[0] = 0x11; // version=1, header_size=1
  header[1] = (msgType << 4) | flag;
  header[2] = 0x10; // serialization=1(JSON), compression=0
  header[3] = 0x00;

  const parts = [header];

  if ((flag & 4) !== 0) { // WithEvent
    const eventBuf = Buffer.alloc(4);
    eventBuf.writeInt32BE(event, 0);
    parts.push(eventBuf);

    if (![EventType.StartConnection, EventType.FinishConnection].includes(event)) {
      const sidBuf = Buffer.from(sessionId || "", "utf-8");
      const sidLen = Buffer.alloc(4);
      sidLen.writeUInt32BE(sidBuf.length, 0);
      parts.push(sidLen, sidBuf);
    }
  }

  const payloadLen = Buffer.alloc(4);
  payloadLen.writeUInt32BE(payloadBuffer.length, 0);
  parts.push(payloadLen, payloadBuffer);

  return Buffer.concat(parts);
}

function parseMessage(buffer) {
  if (buffer.length < 4) return null;
  const msgType = buffer[1] >> 4;
  const flag = buffer[1] & 0x0f;
  
  let offset = 4; 
  let event = 0;
  let sessionId = "";

  if ((flag & 4) !== 0) { // WithEvent
    event = buffer.readInt32BE(offset);
    offset += 4;
    
    // 如果不是 Connection 层面的事件，则有 sessionId
    if (![1, 2, 50, 51, 52].includes(event)) {
      if (offset + 4 <= buffer.length) {
        const sidLen = buffer.readUInt32BE(offset);
        offset += 4;
        sessionId = buffer.toString("utf8", offset, offset + sidLen);
        offset += sidLen;
      }
    }
  }

  // 是否有 sequence (Flag: PositiveSeq=1, NegativeSeq=3)
  let sequence = null;
  if ([MsgType.FullServerResponse, MsgType.AudioOnlyServer, 1, 11, 9].includes(msgType) && (flag === 1 || flag === 3)) {
    if (offset + 4 <= buffer.length) {
      sequence = buffer.readInt32BE(offset);
      offset += 4;
    }
  }

  let payload = Buffer.alloc(0);
  if (offset + 4 <= buffer.length) {
    const payloadLen = buffer.readUInt32BE(offset);
    offset += 4;
    payload = buffer.slice(offset, offset + payloadLen);
  }

  return { msgType, flag, event, sessionId, sequence, payload };
}

// ==========================================
// 3. 业务代理逻辑
// ==========================================
const wss = new WebSocket.Server({ port: 3002 });
console.log(`[TTS Proxy] Server running on ws://localhost:3002`);

wss.on("connection", (clientWs) => {
  console.log("\n=================================================");
  console.log("[TTS Proxy] Frontend Client connected");

  const connectId = uuidv4();
  const sessionId = uuidv4();
  let volcWs = null;
  let isVolcReady = false;
  let textQueue = [];

  // 连接火山
  volcWs = new WebSocket(VOLC_HOST, {
    headers: {
      "X-Api-Key": VOLC_API_KEY,
      "X-Api-Resource-Id": RESOURCE_ID,
      "X-Api-Connect-Id": connectId,
    },
  });

  volcWs.on("open", () => {
    console.log("[Volc] WebSocket Opened. Sending StartConnection & StartSession...");

    // 1. 发送 StartConnection
    volcWs.send(
      buildMessage({
        msgType: MsgType.FullClientRequest,
        flag: 4, 
        event: EventType.StartConnection,
        payload: "{}",
      }),
    );

    // 2. 发送 StartSession
    const sessionPayload = {
      req_params: {
        model: MODEL_VERSION,
        speaker: SPEAKER_ID,
        audio_params: {
          format: "mp3", 
          sample_rate: 24000,
          enable_subtitle: false,
        },
      },
    };

    console.log("[Volc] Sending StartSession Payload:", JSON.stringify(sessionPayload));
    volcWs.send(
      buildMessage({
        msgType: MsgType.FullClientRequest,
        flag: 4,
        event: EventType.StartSession,
        sessionId: sessionId,
        payload: JSON.stringify(sessionPayload),
      }),
    );
  });

  // 处理客户端 (前端) 发来的文本
  clientWs.on("message", (data) => {
    const text = data.toString().trim();
    console.log(`[Frontend] Received text: "${text}"`);
    
    if (text === "STOP") {
      console.log(`[Frontend] Received STOP signal. Waiting for audio to finish...`);
      return;
    }

    if (isVolcReady) {
      sendTextToVolc(text);
    } else {
      console.log(`[Proxy] Volcengine not ready yet. Queuing text...`);
      textQueue.push(text);
    }
  });

  function sendTextToVolc(originalText) {
    // 强制追加中文测试，防止纯英文被模型静默忽略
    const text = "这是一段中文测试文本，如果能听到声音，说明接口工作正常。" + originalText;
    
    console.log(`[Volc] Sending TaskRequest for text: "${text.substring(0, 30)}..."`);
    volcWs.send(
      buildMessage({
        msgType: MsgType.FullClientRequest,
        flag: 4,
        event: EventType.TaskRequest,
        sessionId: sessionId,
        payload: JSON.stringify({ text: text }),
      })
    );
    
    // ⚠️ 删掉了在这里直接发送 FinishSession 的逻辑！
    // 不主动关闭 Session，看看服务端会不会开始吐出音频包。
  }

  
  // 接收火山回调
  volcWs.on("message", (data) => {
    console.log(`\n[Volc] <<< Received raw buffer length: ${data.length}`);
    const msg = parseMessage(data);
    
    if (!msg) {
      console.warn("[Volc] Failed to parse message");
      return;
    }

    const typeStr = getObjKey(MsgType, msg.msgType);
    const eventStr = getObjKey(EventType, msg.event) || msg.event;
    
    console.log(`[Volc] MsgParsed -> MsgType: ${typeStr}(${msg.msgType}), Event: ${eventStr}, Flag: ${msg.flag}, Payload Size: ${msg.payload.length}`);

    // 如果带有 JSON 载荷且较小，尝试打印出来看看
    if (msg.msgType === MsgType.FullServerResponse && msg.payload.length > 0 && msg.payload.length < 1000) {
       console.log(`[Volc] Payload JSON:`, msg.payload.toString('utf8'));
    }

    if (msg.event === EventType.SessionStarted) {
      console.log("[Volc] *** SessionStarted Received! Ready to synthesize ***");
      isVolcReady = true;
      while (textQueue.length > 0) {
        sendTextToVolc(textQueue.shift());
      }
    } 
    else if (msg.msgType === MsgType.AudioOnlyServer) {
      console.log(`[Volc] 🎵 Forwarding Audio chunk (${msg.payload.length} bytes) to Frontend...`);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(msg.payload);
      }
    } 
    else if (msg.msgType === MsgType.Error) {
      console.error("[Volc] ❌ FATAL Error payload:", msg.payload.toString("utf-8"));
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ error: msg.payload.toString("utf-8") }));
      }
    } 
    else if (msg.event === EventType.SessionFinished) {
      console.log("[Volc] Session Finished.");
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ done: true }));
      }
    }
  });

  volcWs.on("error", (err) => {
    console.error("[Volc] WebSocket Error:", err);
  });

  clientWs.on("close", () => {
    console.log("[TTS Proxy] Frontend Client disconnected.");
    if (volcWs && volcWs.readyState === WebSocket.OPEN) {
      volcWs.close();
    }
  });
});
