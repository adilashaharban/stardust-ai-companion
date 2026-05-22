const UI = {
    layer: document.getElementById('ui-layer'),
    apiKeyInput: document.getElementById('api-key'),
    startBtn: document.getElementById('start-btn'),
    statusText: document.getElementById('status-text')
};

const debugPanel = document.getElementById('debug-panel');
function logDebug(msg) {
    const p = document.createElement('div');
    p.innerText = `[${new Date().toLocaleTimeString()}] ${msg}`;
    debugPanel.prepend(p);
    console.log(msg);
}

const videoElement = document.getElementById('input-video');
const canvasElement = document.getElementById('output-canvas');
const canvasCtx = canvasElement.getContext('2d');

let lastResults = null;

// Resize canvas
function resizeCanvas() {
    canvasElement.width = window.innerWidth;
    canvasElement.height = window.innerHeight;
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

// --- Gemini Live API Setup ---
const HOST = 'generativelanguage.googleapis.com';
const WS_URL = `wss://${HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
let ws = null;
let audioContext = null;
let nextPlayTime = 0;
let isSetupComplete = false;

function playAudioChunk(base64Data) {
    if (!audioContext) return;
    const binaryString = atob(base64Data);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    
    // Decode 16kHz Int16 LE
    const int16Array = new Int16Array(bytes.buffer);
    const float32Array = new Float32Array(int16Array.length);
    for(let i=0; i<int16Array.length; i++) {
        float32Array[i] = int16Array[i] / 32768.0;
    }

    const audioBuffer = audioContext.createBuffer(1, float32Array.length, 16000);
    audioBuffer.getChannelData(0).set(float32Array);

    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioContext.destination);
    
    if (nextPlayTime < audioContext.currentTime) {
        nextPlayTime = audioContext.currentTime + 0.02;
    }
    source.start(nextPlayTime);
    nextPlayTime += audioBuffer.duration;
}

function sendAudioChunk(int16Array) {
    // DO NOT SEND AUDIO until setup is complete
    if (!ws || ws.readyState !== WebSocket.OPEN || !isSetupComplete) return;
    
    const uint8Array = new Uint8Array(int16Array.buffer);
    let binary = '';
    const chunk = 8192;
    for (let i = 0, j = uint8Array.length; i < j; i += chunk) {
        binary += String.fromCharCode.apply(null, uint8Array.subarray(i, i + chunk));
    }
    
    const base64Data = btoa(binary);

    const clientContent = {
        realtimeInput: {
            mediaChunks: [{
                mimeType: "audio/pcm;rate=16000",
                data: base64Data
            }]
        }
    };
    ws.send(JSON.stringify(clientContent));
}

function setupWebSocket(apiKey) {
    return new Promise((resolve, reject) => {
        logDebug("Connecting to Gemini Live API...");
        ws = new WebSocket(`${WS_URL}?key=${apiKey}`);
        
        ws.onopen = () => {
            logDebug("WebSocket Open. Sending Setup Message.");
            const setupMessage = {
                setup: {
                    model: "models/gemini-2.0-flash",
                    systemInstruction: {
                        parts: [{ text: "You are Stardust, a soothing, empathetic AI companion. Your purpose is to help users reduce academic or work stress. Provide calming, supportive conversation. Speak with a warm, gentle tone. Keep your responses conversational, natural, and concise." }]
                    }
                }
            };
            ws.send(JSON.stringify(setupMessage));
            // CRITICAL FIX: Do NOT send clientContent or resolve() yet. We must wait for setupComplete from the server!
        };

        ws.onmessage = (event) => {
            const processData = (jsonStr) => {
                try {
                     const msg = JSON.parse(jsonStr);
                     
                     // 1. Wait for setupComplete before sending anything else
                     if (msg.setupComplete) {
                         logDebug("Gemini Setup Complete Received!");
                         isSetupComplete = true;
                         
                         // Now it's safe to initiate conversation
                         logDebug("Sending Initial Greeting text.");
                         const clientContentMsg = {
                             clientContent: {
                                 turns: [{
                                     role: "user",
                                     parts: [{ text: "Hello Stardust, I am here. Please help soothe my stress." }]
                                 }],
                                 turnComplete: true
                             }
                         };
                         ws.send(JSON.stringify(clientContentMsg));
                         
                         // Resolve the promise so media capture can start
                         resolve();
                     }

                     // 2. Handle incoming Audio & Text
                     if (msg.serverContent && msg.serverContent.modelTurn) {
                         const parts = msg.serverContent.modelTurn.parts;
                         for (let p of parts) {
                             if (p.inlineData && p.inlineData.data) {
                                 playAudioChunk(p.inlineData.data);
                             }
                             if (p.text) {
                                 logDebug("AI: " + p.text);
                             }
                         }
                     }
                     
                     // Handle potential errors from server
                     if (msg.error) {
                         logDebug("Server Error: " + JSON.stringify(msg.error));
                     }
                 } catch(e) {
                     logDebug("Error parsing WS msg: " + e.message);
                 }
            }

            if(event.data instanceof Blob) {
               const reader = new FileReader();
               reader.onload = () => processData(reader.result);
               reader.readAsText(event.data);
            } else if (typeof event.data === 'string') {
                 processData(event.data);
            }
        };

        ws.onerror = (e) => {
            logDebug("WebSocket Error occurred.");
            reject(new Error("WebSocket connection failed. Check API Key."));
        };
        
        ws.onclose = (e) => {
            logDebug(`WebSocket Closed. Code: ${e.code}, Reason: ${e.reason}`);
        }
    });
}

// --- Audio Recording Setup ---
async function setupAudio(stream) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    logDebug("AudioContext state: " + audioContext.state);
    
    try {
        await audioContext.audioWorklet.addModule('audio-worklet.js');
        logDebug("Audio Worklet Loaded");
    } catch(e) {
        logDebug("Audio Worklet failed to load: " + e.message);
    }

    const source = audioContext.createMediaStreamSource(stream);
    const processor = new AudioWorkletNode(audioContext, 'audio-processor');
    
    processor.port.onmessage = (e) => {
        const int16Array = e.data;
        sendAudioChunk(int16Array);
    };
    
    source.connect(processor);
    logDebug("Microphone streaming to Gemini started.");
}

// --- MediaPipe Holistic Setup ---
const holistic = new Holistic({
    locateFile: (file) => {
        return `https://cdn.jsdelivr.net/npm/@mediapipe/holistic/${file}`;
    }
});

holistic.setOptions({
    modelComplexity: 1,
    smoothLandmarks: true,
    enableSegmentation: false,
    refineFaceLandmarks: true,
    minDetectionConfidence: 0.5,
    minTrackingConfidence: 0.5
});

holistic.onResults((results) => {
    lastResults = results;
});

// --- Stunning Visuals (Draw Loop) ---
function renderLoop() {
    canvasCtx.save();
    
    // Smooth trailing effect
    canvasCtx.fillStyle = 'rgba(0, 0, 0, 0.2)';
    canvasCtx.fillRect(0, 0, canvasElement.width, canvasElement.height);

    if (lastResults) {
        canvasCtx.globalCompositeOperation = 'lighter';
        
        const time = Date.now();
        const hue = (time / 30) % 360;
        const color = `hsl(${hue}, 100%, 65%)`;
        const glowColor = `hsl(${hue}, 100%, 50%)`;

        canvasCtx.shadowColor = glowColor;
        canvasCtx.shadowBlur = 15;
        
        const drawOpts = {color: '#ffffff', lineWidth: 1, radius: 1.5};
        const connOpts = {color: color, lineWidth: 2.5};

        if (lastResults.leftHandLandmarks) {
            drawConnectors(canvasCtx, lastResults.leftHandLandmarks, HAND_CONNECTIONS, connOpts);
            drawLandmarks(canvasCtx, lastResults.leftHandLandmarks, drawOpts);
        }
        if (lastResults.rightHandLandmarks) {
            drawConnectors(canvasCtx, lastResults.rightHandLandmarks, HAND_CONNECTIONS, connOpts);
            drawLandmarks(canvasCtx, lastResults.rightHandLandmarks, drawOpts);
        }
        if (lastResults.poseLandmarks) {
            drawConnectors(canvasCtx, lastResults.poseLandmarks, POSE_CONNECTIONS, connOpts);
            drawLandmarks(canvasCtx, lastResults.poseLandmarks, drawOpts);
        }
        if (lastResults.faceLandmarks) {
            canvasCtx.shadowBlur = 5;
            drawConnectors(canvasCtx, lastResults.faceLandmarks, FACEMESH_TESSELATION, {color: `hsla(${hue}, 100%, 70%, 0.15)`, lineWidth: 1});
        }
    }

    canvasCtx.restore();
    requestAnimationFrame(renderLoop);
}
requestAnimationFrame(renderLoop);

// --- Initialization ---
async function startMediaAndGemini(apiKey) {
    // 1. Setup Gemini WebSocket First
    // This will now WAIT until setupComplete is received before returning
    await setupWebSocket(apiKey);

    // 2. Request Media (Video + Audio)
    logDebug("Requesting Camera & Mic permissions...");
    const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 1280, height: 720 },
        audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
        }
    });
    logDebug("Media permissions granted.");

    // 3. Attach video to MediaPipe
    videoElement.srcObject = stream;
    videoElement.play();

    const camera = new Camera(videoElement, {
        onFrame: async () => {
            await holistic.send({image: videoElement});
        },
        width: 1280,
        height: 720
    });
    camera.start();
    logDebug("MediaPipe tracking started.");

    // 4. Setup Audio Processing for Gemini
    await setupAudio(stream);
}

// --- UI Binding ---
UI.startBtn.addEventListener('click', async () => {
    const apiKey = UI.apiKeyInput.value.trim();
    if (!apiKey) {
        UI.statusText.innerText = "Please enter an API key.";
        return;
    }
    
    audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    
    UI.statusText.innerText = "Connecting to Gemini & Camera...";
    UI.startBtn.disabled = true;

    try {
        await startMediaAndGemini(apiKey);
        UI.layer.classList.add('hidden');
    } catch (e) {
        logDebug("Fatal Error: " + e.message);
        UI.statusText.innerText = "Error: " + e.message;
        UI.startBtn.disabled = false;
    }
});
