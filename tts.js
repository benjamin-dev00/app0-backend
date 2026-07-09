// tts.js
require('dotenv').config({ path: '.env' });
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');

// === CONFIG ===
const API_KEY = process.env.DOUBAO_API;
// Make sure this matches the voice model you are using in your Volcengine console
const RESOURCE_ID = "seed-tts-2.0"; 
const WS_URL = "wss://openspeech.bytedance.com/api/v3/tts/bidirection";
const PORT = process.env.TTS_PORT || 3002;
// ==============

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('Volcengine TTS Proxy Running\n');
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (clientWs) => {
  console.log("[TTS Backend] Android App connected");

  if (!API_KEY) {
    console.error("[TTS Backend] Missing DOUBAO_API in .env");
    clientWs.send(JSON.stringify({ error: "Missing API Key" }));
    return clientWs.close();
  }

  const sessionId = uuidv4();
  const volcWs = new WebSocket(WS_URL, {
    headers: {
      "X-Api-Key": API_KEY,
      "X-Api-Resource-Id": RESOURCE_ID,
      "X-Api-Connect-Id": uuidv4()
    }
  });

  volcWs.on('open', () => {
    console.log("[TTS Backend] Connected to Volcengine");
    
    // 1. Establish Connection
    volcWs.send(JSON.stringify({ EventType: "StartConnection" }));

    // 2. Start Session
    volcWs.send(JSON.stringify({
      EventType: "StartSession",
      session_id: sessionId,
      req_params: {
        speaker: "ep_design_speech", // Replace with your exact Volcengine Voice ID
        audio_params: {
          format: "pcm",          // Changed to raw PCM for direct Android AudioTrack streaming
          sample_rate: 24000,     // 24000 Hz is standard for seed-tts-2.0
          enable_subtitle: false
        }
      }
    }));
  });

  // Relay streaming text from Android App to Volcengine
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) return; // We only expect text chunks from the client

    const textChunk = data.toString();
    if (textChunk === "STOP") {
        console.log("[TTS Backend] Received STOP from client, finishing session");
        if (volcWs.readyState === WebSocket.OPEN) {
            volcWs.send(JSON.stringify({ EventType: "FinishSession" }));
        }
        return;
    }

    if (volcWs.readyState === WebSocket.OPEN) {
      volcWs.send(JSON.stringify({
        EventType: "TaskRequest",
        session_id: sessionId,
        text: textChunk
      }));
    }
  });

  // Relay audio back to Android App
  volcWs.on('message', (message, isBinary) => {
    // 1. If Volcengine sends raw binary frames, forward directly to Android as binary
    if (isBinary || Buffer.isBuffer(message)) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(message, { binary: true });
      }
      return;
    }

    // 2. If Volcengine sends JSON control messages
    try {
      const resp = JSON.parse(message.toString());
      
      // If the JSON contains a base64 audio payload (depending on specific Volcengine MsgType)
      if (resp.EventType === "TTSResponse" && resp.payload && resp.payload.audio) {
         const audioBuffer = Buffer.from(resp.payload.audio, 'base64');
         if (clientWs.readyState === WebSocket.OPEN) {
             clientWs.send(audioBuffer, { binary: true });
         }
      } 
      // Notify client when the audio stream is fully finished
      else if (resp.EventType === "SessionFinished") {
         if (clientWs.readyState === WebSocket.OPEN) {
             clientWs.send(JSON.stringify({ done: true }));
         }
      }
      else if (resp.EventType === "ConnectionFailed" || resp.EventType === "SessionFailed") {
         console.error("[TTS Backend] Volcengine Error:", resp);
      }
    } catch (e) {
      console.error("[TTS Backend] Failed to parse message:", e.message);
    }
  });

  volcWs.on('close', () => {
    console.log("[TTS Backend] Volcengine connection closed");
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close();
    }
  });

  volcWs.on('error', (err) => {
    console.error("[TTS Backend] Volcengine error:", err);
  });

  clientWs.on('close', () => {
    console.log("[TTS Backend] Android App disconnected");
    if (volcWs.readyState === WebSocket.OPEN) {
      volcWs.send(JSON.stringify({ EventType: "FinishSession" }));
      volcWs.close();
    }
  });
});

server.listen(PORT, () => {
  console.log(`[TTS Proxy] Server running on ws://localhost:${PORT}`);
});
