// tts.js
require('dotenv').config({ path: '.env' });
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');

const API_KEY = process.env.DOUBAO_API;
const RESOURCE_ID = "seed-tts-2.0"; // Use the correct resource ID
const WS_URL = "wss://openspeech.bytedance.com/api/v3/tts/bidirection";
const PORT = process.env.TTS_PORT || 3002;

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('Volcengine TTS Proxy Running\n');
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (clientWs) => {
  console.log("[TTS Backend] Browser/App connected");

  if (!API_KEY) {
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
        speaker: "ep_design_speech", // Replace with your desired Volcengine voice ID
        audio_params: {
          format: "mp3", // Using mp3 makes it easier to play on Android without raw AudioTrack
          sample_rate: 24000,
          enable_subtitle: false
        }
      }
    }));
  });

  // Relay text from Android App to Volcengine
  clientWs.on('message', (data) => {
    const textChunk = data.toString();
    if (textChunk === "STOP") {
        volcWs.send(JSON.stringify({ EventType: "FinishSession" }));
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
  volcWs.on('message', (message) => {
    try {
      const resp = JSON.parse(message.toString());
      
      // If the message contains audio payload (base64 or binary based on Volc docs)
      // Usually, Volcengine sends AudioOnlyServer or FullServerResponse
      if (resp.EventType === "TTSResponse" && resp.payload && resp.payload.audio) {
         // Assuming base64 audio payload inside json, send it to frontend
         clientWs.send(JSON.stringify({ audio: resp.payload.audio }));
      } else if (resp.EventType === "SessionFinished") {
         clientWs.send(JSON.stringify({ done: true }));
      }
    } catch (e) {
      // If it's pure binary payload, just pass it through
      if (Buffer.isBuffer(message)) {
        clientWs.send(message);
      }
    }
  });

  clientWs.on('close', () => {
    if (volcWs.readyState === WebSocket.OPEN) {
      volcWs.send(JSON.stringify({ EventType: "FinishSession" }));
      volcWs.close();
    }
  });
});

server.listen(PORT, () => {
  console.log(`[TTS Proxy] Server running on ws://localhost:${PORT}`);
});

