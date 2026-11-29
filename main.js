const { app, BrowserWindow, ipcMain } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 7842;
const CONFIG_DIR = path.join(app.getPath('userData'), 'GeminiUnityArchitect');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const UNITY_HUB_PROJECTS = path.join(process.env.APPDATA || '', 'UnityHub', 'projects-v1.json');

const PLUGIN_FILES = [
  'GeminiArchitectWindow.cs',
  'GeminiBlueprintExecutor.cs',
  'GeminiPlayModeTester.cs'
];

let state = {
  apiKey: '',
  model: 'gemini-4-hydrogen',
  thinkingLevel: 'HIGH',
  spriteModel: 'gemini-nano-banana-2.1',
  autoInject: true,
  injectedProjects: [],
  logs: []
};

function loadConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      state = { ...state, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
    } catch (_) {}
  }
}

function saveConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    apiKey: state.apiKey,
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    spriteModel: state.spriteModel,
    autoInject: state.autoInject
  }, null, 2));
}

function addLog(msg) {
  const entry = `[${new Date().toLocaleTimeString()}] ${msg}`;
  state.logs.unshift(entry);
  if (state.logs.length > 60) state.logs.pop();
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send('state-updated', state);
  });
}

function syncUnityProjects() {
  if (!state.autoInject || !fs.existsSync(UNITY_HUB_PROJECTS)) return [];
  const pluginDir = path.join(__dirname, 'unity-plugin');
  const injected = [];

  try {
    const raw = JSON.parse(fs.readFileSync(UNITY_HUB_PROJECTS, 'utf8'));
    const projects = raw.data ? Object.keys(raw.data) : Object.keys(raw);

    for (const projPath of projects) {
      const assetsDir = path.join(projPath, 'Assets');
      if (!fs.existsSync(assetsDir)) continue;

      const targetEditorDir = path.join(assetsDir, 'Editor', 'GeminiArchitect');
      fs.mkdirSync(targetEditorDir, { recursive: true });

      for (const file of PLUGIN_FILES) {
        const src = path.join(pluginDir, file);
        const dst = path.join(targetEditorDir, file);
        if (fs.existsSync(src)) {
          const srcContent = fs.readFileSync(src, 'utf8');
          const dstContent = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : '';
          if (srcContent !== dstContent) {
            fs.writeFileSync(dst, srcContent, 'utf8');
          }
        }
      }
      injected.push(projPath);
    }
  } catch (err) {
    addLog(`Unity Hub scan error: ${err.message}`);
  }

  state.injectedProjects = injected;
  return injected;
}

async function callGemini({ model, thinkingLevel, systemPrompt, userPrompt, jsonMode = true }) {
  if (!state.apiKey) throw new Error('API Key is missing. Paste your Google AI Studio key in the desktop app.');
  const targetModel = model || state.model;
  const targetThinking = thinkingLevel || state.thinkingLevel;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent`;
  const generationConfig = {
    thinkingConfig: {
      thinkingLevel: targetThinking
    }
  };
  if (jsonMode) generationConfig.responseMimeType = 'application/json';

  const body = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': state.apiKey
    },
    body: JSON.stringify(body)
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
}

async function generateSpriteBase64(prompt) {
  if (!state.apiKey) return '';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${state.spriteModel}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': state.apiKey
    },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [{
          text: `2D game sprite asset, centered single subject, solid pure white #FFFFFF background, crisp clean edges, no text, no watermark: ${prompt}`
        }]
      }]
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Sprite API HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }
  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find(p => p.inlineData && p.inlineData.data);
  return imgPart ? imgPart.inlineData.data : '';
}

function startBridgeServer() {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/status') {
      res.end(JSON.stringify({
        ok: true,
        hasApiKey: Boolean(state.apiKey),
        model: state.model,
        thinkingLevel: state.thinkingLevel,
        spriteModel: state.spriteModel,
        injectedCount: state.injectedProjects.length
      }));
      return;
    }

    let rawBody = '';
    req.on('data', chunk => { rawBody += chunk; });
    req.on('end', async () => {
      try {
        const payload = rawBody ? JSON.parse(rawBody) : {};

        if (req.method === 'POST' && req.url === '/blueprint') {
          const activeModel = payload.model || state.model;
          const activeThinking = payload.thinkingLevel || state.thinkingLevel;
          const dimensionMode = payload.dimensionMode || 'AUTO';
          addLog(`Blueprint (${dimensionMode}) via ${activeModel} @ ${activeThinking}: "${(payload.prompt || '').slice(0, 55)}..."`);

          const systemPrompt = `You are an expert Unity 2D & 3D Game Architect. Output ONLY valid JSON matching this exact schema:
{
  "gameTitle": "string",
  "dimensionMode": "2D or 3D",
  "blueprintSummary": "string (clear markdown summary of gameplay loop, controls, and architecture)",
  "scripts": [
    { "className": "PlayerController", "code": "using UnityEngine; ..." }
  ],
  "sprites": [
    { "name": "PlayerSprite", "prompt": "top down sci-fi starfighter", "colorHex": "#38BDF8", "width": 128, "height": 128 }
  ],
  "materials": [
    { "name": "NeonFloorMat", "colorHex": "#1E293B", "metallic": 0.2, "smoothness": 0.7, "emissionHex": "#000000" }
  ],
  "sceneObjects": [
    {
      "name": "Player",
      "is3D": false,
      "primitiveType": "None",
      "materialName": "",
      "x": 0, "y": 0, "z": 0,
      "rotX": 0, "rotY": 0, "rotZ": 0,
      "scaleX": 1, "scaleY": 1, "scaleZ": 1,
      "spriteName": "PlayerSprite",
      "addBoxCollider2D": true,
      "addRigidbody2D": true,
      "gravityScale": 0,
      "addBoxCollider3D": false,
      "addRigidbody3D": false,
      "useGravity": true,
      "scriptClassNames": ["PlayerController"],
      "makePrefab": true
    }
  ]
}
Rules:
- Requested dimension preference: ${dimensionMode}. If 3D (or if prompt describes a 3D game), set dimensionMode to "3D", set is3D=true on 3D objects, and use primitiveType from ["Cube", "Sphere", "Capsule", "Cylinder", "Plane", "Quad", "Ramp", "Stairs", "Arch"] with matching materials.
- If 2D, set dimensionMode to "2D", define sprites in "sprites", and reference them by spriteName.
- Every C# script MUST compile cleanly in Unity without missing references or NullReferenceExceptions at startup.
- Use self-initializing patterns in Awake()/Start() (e.g. FindObjectOfType / auto-creating UI Canvas & Text if score UI is referenced) so automated PlayMode tests pass with zero runtime errors!
- Class name MUST match className exactly.`;

          const jsonText = await callGemini({
            model: activeModel,
            thinkingLevel: activeThinking,
            systemPrompt,
            userPrompt: payload.prompt,
            jsonMode: true
          });

          addLog('Blueprint JSON generated successfully.');
          res.end(jsonText);
        } else if (req.method === 'POST' && req.url === '/sprite') {
          addLog(`Nano Banana 2.1 generating sprite: ${payload.name}`);
          const base64 = await generateSpriteBase64(payload.prompt || payload.name);
          addLog(base64 ? `Sprite '${payload.name}' ready (${Math.round(base64.length / 1024)} KB).` : `Sprite '${payload.name}' returned empty; using fallback.`);
          res.end(JSON.stringify({ base64 }));
        } else if (req.method === 'POST' && req.url === '/assist') {
          const activeModel = payload.model || state.model;
          const activeThinking = payload.thinkingLevel || state.thinkingLevel;
          addLog(`Copilot / Auto-Fix (${activeModel} @ ${activeThinking})`);

          const systemPrompt = `You are a live Unity Editor Copilot & Automated Error Healer. Inspect the user's question, active scene hierarchy, compiler/runtime errors, and scripts.
Return ONLY valid JSON matching this schema:
{
  "explanation": "Clear, direct explanation of the root cause and fix.",
  "patches": [
    { "filePath": "Assets/Scripts/Generated/Example.cs", "fullCode": "using UnityEngine; ..." }
  ]
}
Rules:
- Provide complete, drop-in C# files in patches so Unity can apply them immediately.
- Eliminate all NullReferenceExceptions, unassigned Inspector references, and compiler errors.`;

          const userPrompt = `Question / Task: ${payload.question}
Selected Object: ${payload.selectedObject || 'None'}
Scene Hierarchy: ${payload.sceneHierarchy || 'Not provided'}
Console / Runtime Errors: ${payload.consoleErrors || 'None'}
Project Scripts:
${payload.scriptsContext || 'None'}`;

          const jsonText = await callGemini({
            model: activeModel,
            thinkingLevel: activeThinking,
            systemPrompt,
            userPrompt,
            jsonMode: true
          });
          res.end(jsonText);
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'Unknown route' }));
        }
      } catch (err) {
        addLog(`Error: ${err.message}`);
        res.statusCode = 500;
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  });

  server.listen(PORT, '127.0.0.1', () => {
    addLog(`Bridge server listening on http://127.0.0.1:${PORT}`);
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 860,
    height: 720,
    backgroundColor: '#0d1117',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
}

app.whenReady().then(() => {
  loadConfig();
  syncUnityProjects();
  if (fs.existsSync(UNITY_HUB_PROJECTS)) {
    fs.watchFile(UNITY_HUB_PROJECTS, { interval: 3000 }, () => {
      syncUnityProjects();
      addLog('Unity Hub updated — synced 3 Editor plugin scripts.');
    });
  }
  startBridgeServer();
  createWindow();
});

ipcMain.handle('get-state', () => state);
ipcMain.handle('save-settings', (_, newSettings) => {
  state = { ...state, ...newSettings };
  saveConfig();
  syncUnityProjects();
  addLog(`Saved settings: ${state.model} (${state.thinkingLevel}) | Sprites: ${state.spriteModel}`);
  return state;
});
ipcMain.handle('sync-now', () => {
  const list = syncUnityProjects();
  addLog(`Synced Unity Editor plugin into ${list.length} project(s).`);
  return state;
});
