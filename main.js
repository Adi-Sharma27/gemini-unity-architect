const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const PORT = 7842;
const CONFIG_DIR = path.join(app.getPath('userData'), 'GeminiUnityArchitect');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const PLUGIN_FILES = [
  'GeminiArchitectWindow.cs',
  'GeminiBlueprintExecutor.cs',
  'GeminiPlayModeTester.cs'
];

let mainWin = null;
let tray = null;
let isQuitting = false;

let state = {
  apiKey: '',
  model: 'gemini-4-hydrogen',
  thinkingLevel: 'HIGH',
  spriteModel: 'gemini-nano-banana-2.1',
  unityConnected: false,
  unityHubExePath: '',
  manualProjects: [],
  discoveredProjects: [],
  injectedProjects: [],
  openAtLogin: true,
  minimizeToTray: true,
  logs: []
};

function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.normalize(p.trim().replace(/^["']|["']$/g, ''));
}

function isValidUnityProject(dirPath) {
  if (!dirPath) return false;
  try {
    const assetsDir = path.join(dirPath, 'Assets');
    const settingsDir = path.join(dirPath, 'ProjectSettings');
    return fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory() &&
           fs.existsSync(settingsDir) && fs.statSync(settingsDir).isDirectory();
  } catch (_) {
    return false;
  }
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      state = { ...state, ...saved };
      if (!Array.isArray(state.manualProjects)) state.manualProjects = [];
    } catch (_) {}
  }
  if (!state.unityHubExePath) {
    const candidates = [
      'C:\\Program Files\\Unity Hub\\Unity Hub.exe',
      'D:\\Program Files\\Unity Hub\\Unity Hub.exe',
      'D:\\Unity Hub\\Unity Hub.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Unity Hub', 'Unity Hub.exe')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        state.unityHubExePath = c;
        break;
      }
    }
  }
}

function saveConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    apiKey: state.apiKey,
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    spriteModel: state.spriteModel,
    unityConnected: state.unityConnected,
    unityHubExePath: state.unityHubExePath,
    manualProjects: state.manualProjects,
    openAtLogin: state.openAtLogin,
    minimizeToTray: state.minimizeToTray
  }, null, 2));

  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(state.openAtLogin),
      path: process.execPath
    });
  } catch (_) {}
}

function addLog(msg) {
  const entry = `[${new Date().toLocaleTimeString()}] ${msg}`;
  state.logs.unshift(entry);
  if (state.logs.length > 80) state.logs.pop();
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('state-updated', state);
  }
}

// Multi-source Unity Project Discovery:
// 1. Unity Hub JSON files (projects-v1.json, projects.json in %APPDATA% and %LOCALAPPDATA%)
// 2. Windows Registry (HKCU\Software\Unity Technologies\Unity Editor 5.x -> RecentlyUsedProjectPaths)
// 3. Common project folders on C:\ and D:\ drives
function discoverAllUnityProjects() {
  const foundSet = new Set();

  const tryAdd = (candidatePath) => {
    const norm = normalizeWinPath(candidatePath);
    if (norm && isValidUnityProject(norm)) {
      foundSet.add(norm);
    }
  };

  // Source 1: Unity Hub JSON files
  const hubJsonCandidates = [
    path.join(process.env.APPDATA || '', 'UnityHub', 'projects-v1.json'),
    path.join(process.env.APPDATA || '', 'UnityHub', 'projects.json'),
    path.join(process.env.LOCALAPPDATA || '', 'UnityHub', 'projects-v1.json'),
    path.join(process.env.LOCALAPPDATA || '', 'UnityHub', 'projects.json')
  ];

  for (const jsonFile of hubJsonCandidates) {
    if (!fs.existsSync(jsonFile)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      const container = raw.data || raw.projects || raw;
      if (Array.isArray(container)) {
        for (const item of container) {
          if (typeof item === 'string') tryAdd(item);
          else if (item && item.path) tryAdd(item.path);
        }
      } else if (container && typeof container === 'object') {
        for (const [key, val] of Object.entries(container)) {
          tryAdd(key);
          if (val && typeof val === 'object' && val.path) tryAdd(val.path);
        }
      }
    } catch (e) {
      addLog(`Hub JSON read warning (${path.basename(jsonFile)}): ${e.message}`);
    }
  }

  // Source 2: Windows Registry (Unity Editor RecentlyUsedProjectPaths)
  if (process.platform === 'win32') {
    const regKeys = [
      'HKCU\\Software\\Unity Technologies\\Unity Editor 5.x',
      'HKCU\\Software\\Unity Technologies\\Unity Editor 6.x'
    ];
    for (const rk of regKeys) {
      try {
        const output = execSync(`reg query "${rk}"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const lines = output.split(/\r?\n/);
        for (const line of lines) {
          if (line.includes('RecentlyUsedProjectPaths')) {
            const match = line.match(/REG_(?:SZ|BINARY)\s+(.+)$/);
            if (match && match[1]) {
              let val = match[1].trim();
              // Handle hex-encoded REG_BINARY UTF-8/ASCII strings if Unity stored binary
              if (/^[0-9A-Fa-f]+$/.test(val) && val.length > 8) {
                const buf = Buffer.from(val, 'hex');
                val = buf.toString('utf8').replace(/\0/g, '');
              }
              tryAdd(val);
            }
          }
        }
      } catch (_) {}
    }
  }

  // Source 3: Scan common Unity project parent folders on C: and D:
  const userProfile = process.env.USERPROFILE || '';
  const commonRoots = [
    path.join(userProfile, 'UnityProjects'),
    path.join(userProfile, 'Documents', 'UnityProjects'),
    path.join(userProfile, 'Documents'),
    path.join(userProfile, 'Desktop'),
    'D:\\UnityProjects',
    'D:\\Unity',
    'D:\\Projects',
    'D:\\Games',
    'C:\\UnityProjects'
  ];

  for (const rootDir of commonRoots) {
    if (!fs.existsSync(rootDir)) continue;
    try {
      tryAdd(rootDir);
      const entries = fs.readdirSync(rootDir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isDirectory()) {
          tryAdd(path.join(rootDir, ent.name));
        }
      }
    } catch (_) {}
  }

  // Source 4: Previously manually connected folders
  for (const mp of state.manualProjects) {
    tryAdd(mp);
  }

  state.discoveredProjects = Array.from(foundSet);
  return state.discoveredProjects;
}

function injectPluginIntoProject(projPath) {
  const norm = normalizeWinPath(projPath);
  if (!isValidUnityProject(norm)) return false;

  const pluginDir = path.join(__dirname, 'unity-plugin');
  const targetEditorDir = path.join(norm, 'Assets', 'Editor', 'GeminiArchitect');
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
  return true;
}

function syncAllConnectedProjects() {
  const discovered = discoverAllUnityProjects();
  if (!state.unityConnected) {
    state.injectedProjects = [];
    return [];
  }

  const allTargets = new Set([...discovered, ...state.manualProjects.map(normalizeWinPath)]);
  const injected = [];

  for (const proj of allTargets) {
    try {
      if (injectPluginIntoProject(proj)) {
        injected.push(proj);
      }
    } catch (err) {
      addLog(`Failed syncing ${proj}: ${err.message}`);
    }
  }

  state.injectedProjects = injected;
  return injected;
}

async function callGemini({ model, thinkingLevel, systemPrompt, userPrompt, jsonMode = true }) {
  if (!state.apiKey) throw new Error('API Key is missing. Paste your Google AI Studio key in Gemini Unity Architect.');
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
        unityConnected: state.unityConnected,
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
    addLog(`Installed background bridge active on http://127.0.0.1:${PORT}`);
  });
}

function createTray() {
  try {
    // Simple 16x16 blue/cyan PNG icon buffer for Windows System Tray
    const iconDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWklEQVR4nGNgGAWjgP6ASUpK6j8DA8N/BgYGBhQxMjIy/P///z8DAwPDfwYGBkYGBgYGBgYGRgYGhn8MDAwMjIyMjP8ZGBgY/zMwMDD+Z2BgYPrPwMDA9J+BgQEA1x8Q8Q0l4/0AAAAASUVORK5CYII=';
    const icon = nativeImage.createFromDataURL(iconDataUrl);
    tray = new Tray(icon);
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open Gemini Unity Architect',
        click: () => {
          if (mainWin) {
            mainWin.show();
            mainWin.focus();
          }
        }
      },
      {
        label: 'Sync All Connected Unity Projects',
        click: () => {
          const synced = syncAllConnectedProjects();
          addLog(`Tray sync complete: ${synced.length} project(s) updated.`);
        }
      },
      { type: 'separator' },
      {
        label: 'Quit Bridge & App',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);
    tray.setToolTip('Gemini Unity Architect (Bridge :7842)');
    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      if (mainWin) {
        mainWin.show();
        mainWin.focus();
      }
    });
  } catch (_) {}
}

function createWindow() {
  mainWin = new BrowserWindow({
    width: 920,
    height: 780,
    backgroundColor: '#0d1117',
    title: 'Gemini Unity Architect',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.loadFile('index.html');

  mainWin.on('close', (e) => {
    if (!isQuitting && state.minimizeToTray) {
      e.preventDefault();
      mainWin.hide();
      addLog('Minimized to Windows System Tray — Unity bridge remains active.');
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });

  app.whenReady().then(() => {
    loadConfig();
    discoverAllUnityProjects();
    if (state.unityConnected) {
      syncAllConnectedProjects();
    }

    const hubJson = path.join(process.env.APPDATA || '', 'UnityHub', 'projects-v1.json');
    if (fs.existsSync(hubJson)) {
      fs.watchFile(hubJson, { interval: 3000 }, () => {
        discoverAllUnityProjects();
        if (state.unityConnected) {
          syncAllConnectedProjects();
          addLog('Unity Hub change detected — synced Editor plugin.');
        }
      });
    }

    startBridgeServer();
    createTray();
    createWindow();
  });
}

ipcMain.handle('get-state', () => {
  discoverAllUnityProjects();
  return state;
});

ipcMain.handle('connect-unity-auto', () => {
  state.unityConnected = true;
  const discovered = discoverAllUnityProjects();
  const synced = syncAllConnectedProjects();
  saveConfig();
  addLog(`Connected with Unity! Discovered ${discovered.length} project(s), synced plugin into ${synced.length}.`);
  return state;
});

ipcMain.handle('browse-unity-folder', async () => {
  const result = await dialog.showOpenDialog(mainWin, {
    title: 'Select a Unity Project Folder (or Parent Folder containing Unity Projects)',
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return { canceled: true, state };
  }

  const chosen = normalizeWinPath(result.filePaths[0]);
  let addedCount = 0;

  if (isValidUnityProject(chosen)) {
    if (!state.manualProjects.includes(chosen)) state.manualProjects.push(chosen);
    addedCount = 1;
  } else {
    // Check 1 level down in case the user picked a parent folder like D:\UnityProjects
    try {
      const subs = fs.readdirSync(chosen, { withFileTypes: true });
      for (const s of subs) {
        if (!s.isDirectory()) continue;
        const subPath = path.join(chosen, s.name);
        if (isValidUnityProject(subPath)) {
          if (!state.manualProjects.includes(subPath)) state.manualProjects.push(subPath);
          addedCount++;
        }
      }
    } catch (_) {}
  }

  if (addedCount === 0) {
    addLog(`Selected folder is not a Unity project (missing Assets/ and ProjectSettings/): ${chosen}`);
    return { canceled: false, error: 'Selected folder does not contain Assets/ and ProjectSettings/. Pick a Unity project folder or parent workspace folder.', state };
  }

  state.unityConnected = true;
  saveConfig();
  const synced = syncAllConnectedProjects();
  addLog(`Connected ${addedCount} Unity project(s) from "${chosen}". Total connected: ${synced.length}.`);
  return { canceled: false, addedCount, state };
});

ipcMain.handle('remove-project', (_, projPath) => {
  const norm = normalizeWinPath(projPath);
  state.manualProjects = state.manualProjects.filter(p => normalizeWinPath(p) !== norm);
  saveConfig();
  syncAllConnectedProjects();
  addLog(`Removed project from manual list: ${norm}`);
  return state;
});

ipcMain.handle('save-settings', (_, newSettings) => {
  state = { ...state, ...newSettings };
  saveConfig();
  if (state.unityConnected) {
    syncAllConnectedProjects();
  }
  addLog(`Saved settings: ${state.model} (${state.thinkingLevel}) | Auto-start: ${state.openAtLogin}`);
  return state;
});

ipcMain.handle('launch-unity-hub', () => {
  if (state.unityHubExePath && fs.existsSync(state.unityHubExePath)) {
    shell.openPath(state.unityHubExePath);
    addLog(`Launched Unity Hub: ${state.unityHubExePath}`);
    return { ok: true };
  }
  return { ok: false, error: 'Unity Hub.exe not found at default path.' };
});
