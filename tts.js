require('dotenv').config({ path: '.env' });
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const url = require('url'); // <-- ADD THIS

// === CONFIG ===
const API_KEY = process.env.DOUBAO_API;
const RESOURCE_ID = "seed-tts-2.0"; 
const WS_URL = "wss://openspeech.bytedance.com/api/v3/tts/bidirection";
const PORT = process.env.TTS_PORT || 3002;
// ==============

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('Volcengine TTS Proxy Running\n');
});

const wss = new WebSocket.Server({ server });

// ADD 'req' parameter here to read the connection URL
wss.on('connection', (clientWs, req) => {
  console.log("[TTS Backend] Android App connected");

  // --- EXTRACT FORMAT FROM URL ---
  // e.g., ws://localhost:3002/?format=mp3
  const query = url.parse(req.url, true).query;
  // Default to pcm, but allow mp3, wav, or ogg_opus
  const audioFormat = query.format === 'mp3' ? 'mp3' : 'pcm'; 
  console.log(`[TTS Backend] Requested Audio Format: ${audioFormat}`);
  // -------------------------------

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
        speaker: "ep_design_speech", 
        audio_params: {
          format: audioFormat,    // <-- USE THE DYNAMIC FORMAT HERE
          sample_rate: 24000,     
          enable_subtitle: false
        }
      }
    }));
  });

  // Relay streaming text from Android App to Volcengine
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) return; 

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
    if (isBinary || Buffer.isBuffer(message)) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(message, { binary: true });
      }
      return;
    }

    try {
      const resp = JSON.parse(message.toString());
      
      if (resp.EventType === "TTSResponse" && resp.payload && resp.payload.audio) {
         const audioBuffer = Buffer.from(resp.payload.audio, 'base64');
         if (clientWs.readyState === WebSocket.OPEN) {
             clientWs.send(audioBuffer, { binary: true });
         }
      } 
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
