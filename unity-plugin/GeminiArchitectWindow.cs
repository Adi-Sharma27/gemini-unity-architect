using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEngine;
using UnityEngine.Networking;

namespace GeminiArchitect
{
    [Serializable]
    public class ScriptSpec
    {
        public string className;
        public string code;
    }

    [Serializable]
    public class SpriteSpec
    {
        public string name;
        public string prompt;
        public string colorHex;
        public int width;
        public int height;
    }

    [Serializable]
    public class MaterialSpec
    {
        public string name;
        public string colorHex;
        public float metallic;
        public float smoothness = 0.5f;
        public string emissionHex;
    }

    [Serializable]
    public class SceneObjectSpec
    {
        public string name;
        public bool is3D;
        public string primitiveType;
        public string materialName;
        public float x, y, z;
        public float rotX, rotY, rotZ;
        public float scaleX = 1f, scaleY = 1f, scaleZ = 1f;
        public string spriteName;
        public bool addBoxCollider2D;
        public bool addRigidbody2D;
        public float gravityScale;
        public bool addBoxCollider3D;
        public bool addRigidbody3D;
        public bool useGravity = true;
        public List<string> scriptClassNames;
        public bool makePrefab;
    }

    [Serializable]
    public class GameBlueprint
    {
        public string gameTitle;
        public string dimensionMode;
        public string blueprintSummary;
        public List<ScriptSpec> scripts;
        public List<SpriteSpec> sprites;
        public List<MaterialSpec> materials;
        public List<SceneObjectSpec> sceneObjects;
    }

    [Serializable]
    public class SpriteResponse
    {
        public string base64;
    }

    [Serializable]
    public class CodePatch
    {
        public string filePath;
        public string fullCode;
    }

    [Serializable]
    public class AssistResponse
    {
        public string explanation;
        public List<CodePatch> patches;
    }

    [InitializeOnLoad]
    public class GeminiArchitectWindow : EditorWindow
    {
        public const string BridgeUrl = "http://127.0.0.1:7842";
        private const string SessionOpenedKey = "GeminiArchitect_OpenedOnce";
        public const string PendingBlueprintPath = "Library/GeminiPendingBlueprint.json";
        public const string RunPlayTestFlagPath = "Library/GeminiRunPlayTest.flag";
        private const string RepairAttemptsKey = "GeminiArchitect_RepairAttempts";
        public const string PlayTestRepairAttemptsKey = "GeminiArchitect_PlayTestRepairAttempts";

        private int _tabIndex;
        private string _gamePrompt = "Create a 3D sci-fi obstacle runner where the player moves left/right, jumps over glowing barriers and ramps, collects energy cubes, and tracks score.";
        private string _blueprintDisplay = "";
        private string _statusMessage = "Ready.";
        private bool _isBusy;

        private string _modelOverride = "gemini-4-hydrogen";
        private string _thinkingOverride = "HIGH";
        private int _dimensionIndex = 0; // 0 = AUTO, 1 = 2D, 2 = 3D
        private bool _autoPlayTest = true;
        private bool _removeSpriteBg = true;

        private readonly string[] _models = { "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash" };
        private readonly string[] _thinkingLevels = { "LOW", "MEDIUM", "HIGH", "XHIGH" };
        private readonly string[] _dimensions = { "AUTO", "2D", "3D" };

        private string _assistQuestion = "";
        private AssistResponse _lastAssist;
        private Vector2 _scroll;

        private static readonly List<string> RecentErrors = new List<string>();

        static GeminiArchitectWindow()
        {
            Application.logMessageReceived += OnLogReceived;
            CompilationPipeline.assemblyCompilationFinished += OnAssemblyCompilationFinished;

            EditorApplication.delayCall += () =>
            {
                if (!SessionState.GetBool(SessionOpenedKey, false))
                {
                    SessionState.SetBool(SessionOpenedKey, true);
                    ShowWindow();
                }
            };
        }

        [MenuItem("Window/Gemini Game Architect")]
        public static void ShowWindow()
        {
            var win = GetWindow<GeminiArchitectWindow>("Gemini Architect");
            win.minSize = new Vector2(400, 560);
            win.Show();
        }

        private static void OnLogReceived(string condition, string stackTrace, LogType type)
        {
            if (type == LogType.Error || type == LogType.Exception)
            {
                string entry = $"{condition}\n{stackTrace}";
                if (!RecentErrors.Contains(entry))
                {
                    RecentErrors.Add(entry);
                    if (RecentErrors.Count > 15) RecentErrors.RemoveAt(0);
                }
            }
        }

        private static void OnAssemblyCompilationFinished(string assemblyPath, CompilerMessage[] messages)
        {
            var errors = new List<string>();
            foreach (var msg in messages)
            {
                if (msg.type == CompilerMessageType.Error)
                    errors.Add($"{msg.file}({msg.line},{msg.column}): {msg.message}");
            }

            if (errors.Count == 0)
            {
                SessionState.SetInt(RepairAttemptsKey, 0);
                return;
            }

            int attempts = SessionState.GetInt(RepairAttemptsKey, 0);
            if (attempts >= 3) return;
            SessionState.SetInt(RepairAttemptsKey, attempts + 1);

            string joinedErrors = string.Join("\n", errors);
            EditorApplication.delayCall += () => RequestAutoFix("Fix all C# compiler errors automatically so the project compiles cleanly.", joinedErrors);
        }

        public static void RequestAutoFix(string taskDescription, string errorLog, Action onComplete = null)
        {
            string payload = JsonUtility.ToJson(new AssistRequestPayload
            {
                question = taskDescription,
                model = "gemini-4-hydrogen",
                thinkingLevel = "HIGH",
                sceneHierarchy = GetSceneHierarchySummary(),
                consoleErrors = errorLog,
                scriptsContext = CollectGeneratedScriptsContext()
            });

            PostJson($"{BridgeUrl}/assist", payload, response =>
            {
                var parsed = JsonUtility.FromJson<AssistResponse>(response);
                if (parsed?.patches != null && parsed.patches.Count > 0)
                {
                    ApplyPatches(parsed.patches);
                    AssetDatabase.Refresh();
                }
                onComplete?.Invoke();
            }, _ => onComplete?.Invoke());
        }

        public static void ApplyPatches(List<CodePatch> patches)
        {
            foreach (var patch in patches)
            {
                if (string.IsNullOrEmpty(patch.filePath) || string.IsNullOrEmpty(patch.fullCode)) continue;
                string dir = Path.GetDirectoryName(patch.filePath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(patch.filePath, patch.fullCode);
            }
        }

        public static string CollectGeneratedScriptsContext()
        {
            string genDir = "Assets/Scripts/Generated";
            if (!Directory.Exists(genDir)) return "None";
            var sb = new StringBuilder();
            foreach (string file in Directory.GetFiles(genDir, "*.cs"))
            {
                sb.AppendLine($"--- FILE: {file.Replace("\\", "/")} ---");
                sb.AppendLine(File.ReadAllText(file));
            }
            return sb.ToString();
        }

        public static string GetSceneHierarchySummary()
        {
            var sb = new StringBuilder();
            foreach (var go in UnityEngine.Object.FindObjectsOfType<GameObject>())
            {
                if (go.transform.parent != null) continue;
                sb.AppendLine($"- {go.name} pos={go.transform.position}");
            }
            return sb.Length > 0 ? sb.ToString() : "Empty";
        }

        private void OnGUI()
        {
            EditorGUILayout.Space(6);
            EditorGUILayout.LabelField("Gemini Game Architect v3", EditorStyles.boldLabel);

            EditorGUILayout.BeginHorizontal();
            int mIdx = Mathf.Max(0, Array.IndexOf(_models, _modelOverride));
            mIdx = EditorGUILayout.Popup(mIdx, _models);
            _modelOverride = _models[mIdx];

            int tIdx = Mathf.Max(0, Array.IndexOf(_thinkingLevels, _thinkingOverride));
            tIdx = EditorGUILayout.Popup(tIdx, _thinkingLevels, GUILayout.Width(85));
            _thinkingOverride = _thinkingLevels[tIdx];

            _dimensionIndex = EditorGUILayout.Popup(_dimensionIndex, _dimensions, GUILayout.Width(68));
            EditorGUILayout.EndHorizontal();

            EditorGUILayout.BeginHorizontal();
            _autoPlayTest = EditorGUILayout.ToggleLeft("Auto PlayMode Test & Heal", _autoPlayTest, GUILayout.Width(185));
            _removeSpriteBg = EditorGUILayout.ToggleLeft("Transparent PNG Keying", _removeSpriteBg, GUILayout.Width(175));
            EditorGUILayout.EndHorizontal();

            EditorGUILayout.Space(4);
            _tabIndex = GUILayout.Toolbar(_tabIndex, new[] { "1. Prompt to Blueprint", "2. Live Copilot & Fix" });
            EditorGUILayout.Space(6);

            _scroll = EditorGUILayout.BeginScrollView(_scroll);

            if (_tabIndex == 0)
                DrawBlueprintTab();
            else
                DrawCopilotTab();

            EditorGUILayout.EndScrollView();

            EditorGUILayout.Space(4);
            EditorGUILayout.HelpBox(_statusMessage, _isBusy ? MessageType.Warning : MessageType.Info);
        }

        private void DrawBlueprintTab()
        {
            EditorGUILayout.LabelField("Describe your 2D or 3D game:", EditorStyles.miniBoldLabel);
            _gamePrompt = EditorGUILayout.TextArea(_gamePrompt, GUILayout.Height(86));

            EditorGUI.BeginDisabledGroup(_isBusy);
            if (GUILayout.Button("Generate Blueprint, Assets, Scene & Auto-Test", GUILayout.Height(34)))
            {
                BuildFromPrompt();
            }

            if (GUILayout.Button("Run 5s PlayMode Verification Now", GUILayout.Height(24)))
            {
                SessionState.SetInt(PlayTestRepairAttemptsKey, 0);
                GeminiPlayModeTester.StartAutomatedPlayTest();
            }
            EditorGUI.EndDisabledGroup();

            if (!string.IsNullOrEmpty(_blueprintDisplay))
            {
                EditorGUILayout.Space(8);
                EditorGUILayout.LabelField("Generated Game Blueprint", EditorStyles.boldLabel);
                EditorGUILayout.TextArea(_blueprintDisplay, GUILayout.ExpandHeight(true));
            }
        }

        private void DrawCopilotTab()
        {
            EditorGUILayout.LabelField("Stuck? Ask Gemini (reads Scene, Selection & Console):", EditorStyles.miniBoldLabel);
            _assistQuestion = EditorGUILayout.TextArea(_assistQuestion, GUILayout.Height(70));

            EditorGUI.BeginDisabledGroup(_isBusy);
            if (GUILayout.Button("Ask & Generate Solution", GUILayout.Height(30)))
            {
                AskCopilot();
            }
            EditorGUI.EndDisabledGroup();

            if (_lastAssist != null)
            {
                EditorGUILayout.Space(8);
                EditorGUILayout.LabelField("Solution:", EditorStyles.boldLabel);
                EditorGUILayout.HelpBox(_lastAssist.explanation, MessageType.None);

                if (_lastAssist.patches != null && _lastAssist.patches.Count > 0)
                {
                    GUI.backgroundColor = new Color(0.2f, 0.75f, 0.35f);
                    if (GUILayout.Button($"Apply Solution ({_lastAssist.patches.Count} file(s))", GUILayout.Height(32)))
                    {
                        ApplyPatches(_lastAssist.patches);
                        AssetDatabase.Refresh();
                        _statusMessage = "Applied AI patches and triggered Unity recompile.";
                    }
                    GUI.backgroundColor = Color.white;
                }
            }
        }

        private void BuildFromPrompt()
        {
            _isBusy = true;
            _statusMessage = $"Thinking with {_modelOverride} ({_thinkingOverride})...";
            RecentErrors.Clear();
            SessionState.SetInt(PlayTestRepairAttemptsKey, 0);

            string reqJson = JsonUtility.ToJson(new BlueprintRequestPayload
            {
                prompt = _gamePrompt,
                model = _modelOverride,
                thinkingLevel = _thinkingOverride,
                dimensionMode = _dimensions[_dimensionIndex]
            });

            PostJson($"{BridgeUrl}/blueprint", reqJson, response =>
            {
                var bp = JsonUtility.FromJson<GameBlueprint>(response);
                if (bp == null)
                {
                    _isBusy = false;
                    _statusMessage = "Failed to parse blueprint JSON.";
                    Repaint();
                    return;
                }

                _blueprintDisplay = $"TITLE: {bp.gameTitle} [{bp.dimensionMode}]\n\n{bp.blueprintSummary}";
                Directory.CreateDirectory("Assets/Scripts/Generated");
                Directory.CreateDirectory("Assets/Sprites/Generated");

                if (bp.scripts != null)
                {
                    foreach (var s in bp.scripts)
                    {
                        string path = $"Assets/Scripts/Generated/{s.className}.cs";
                        File.WriteAllText(path, s.code);
                    }
                }

                // Fetch real Nano Banana 2.1 PNG sprites sequentially before compiling
                DownloadSpritesSequentially(bp.sprites, 0, () =>
                {
                    File.WriteAllText(PendingBlueprintPath, response);
                    if (_autoPlayTest)
                        File.WriteAllText(RunPlayTestFlagPath, "1");
                    else if (File.Exists(RunPlayTestFlagPath))
                        File.Delete(RunPlayTestFlagPath);

                    _isBusy = false;
                    _statusMessage = "Scripts & Nano Banana 2.1 sprites ready. Compiling & building scene...";
                    Repaint();
                    AssetDatabase.Refresh();
                });
            }, err =>
            {
                _isBusy = false;
                _statusMessage = $"Bridge Error: {err}";
                Repaint();
            });
        }

        private void DownloadSpritesSequentially(List<SpriteSpec> sprites, int index, Action onAllDone)
        {
            if (sprites == null || index >= sprites.Count)
            {
                onAllDone?.Invoke();
                return;
            }

            var sp = sprites[index];
            _statusMessage = $"Generating Nano Banana 2.1 sprite ({index + 1}/{sprites.Count}): {sp.name}...";
            Repaint();

            string spriteReq = JsonUtility.ToJson(new SpriteRequestPayload
            {
                name = sp.name,
                prompt = string.IsNullOrEmpty(sp.prompt) ? sp.name : sp.prompt
            });

            PostJson($"{BridgeUrl}/sprite", spriteReq, res =>
            {
                var parsed = JsonUtility.FromJson<SpriteResponse>(res);
                if (parsed != null && !string.IsNullOrEmpty(parsed.base64))
                {
                    SaveBase64Sprite(sp, parsed.base64, _removeSpriteBg);
                }
                else
                {
                    CreateFallbackSprite(sp);
                }
                DownloadSpritesSequentially(sprites, index + 1, onAllDone);
            }, _ =>
            {
                CreateFallbackSprite(sp);
                DownloadSpritesSequentially(sprites, index + 1, onAllDone);
            });
        }

        private static void SaveBase64Sprite(SpriteSpec sp, string base64, bool stripSolidBg)
        {
            try
            {
                byte[] bytes = Convert.FromBase64String(base64);
                if (stripSolidBg)
                {
                    var tex = new Texture2D(2, 2, TextureFormat.RGBA32, false);
                    if (tex.LoadImage(bytes))
                    {
                        Color bg = tex.GetPixel(0, tex.height - 1);
                        Color[] pixels = tex.GetPixels();
                        for (int i = 0; i < pixels.Length; i++)
                        {
                            float dist = Mathf.Abs(pixels[i].r - bg.r) + Mathf.Abs(pixels[i].g - bg.g) + Mathf.Abs(pixels[i].b - bg.b);
                            if (dist < 0.18f)
                                pixels[i].a = 0f;
                        }
                        tex.SetPixels(pixels);
                        tex.Apply();
                        bytes = tex.EncodeToPNG();
                        DestroyImmediate(tex);
                    }
                }

                string assetPath = $"Assets/Sprites/Generated/{sp.name}.png";
                File.WriteAllBytes(assetPath, bytes);
                ImportAsSprite(assetPath);
            }
            catch
            {
                CreateFallbackSprite(sp);
            }
        }

        private static void CreateFallbackSprite(SpriteSpec sp)
        {
            int w = Mathf.Clamp(sp.width > 0 ? sp.width : 64, 16, 512);
            int h = Mathf.Clamp(sp.height > 0 ? sp.height : 64, 16, 512);
            var tex = new Texture2D(w, h, TextureFormat.RGBA32, false);
            ColorUtility.TryParseHtmlString(string.IsNullOrEmpty(sp.colorHex) ? "#38BDF8" : sp.colorHex, out Color col);

            var pixels = new Color[w * h];
            for (int i = 0; i < pixels.Length; i++) pixels[i] = col;
            tex.SetPixels(pixels);
            tex.Apply();

            string assetPath = $"Assets/Sprites/Generated/{sp.name}.png";
            File.WriteAllBytes(assetPath, tex.EncodeToPNG());
            DestroyImmediate(tex);
            ImportAsSprite(assetPath);
        }

        private static void ImportAsSprite(string assetPath)
        {
            AssetDatabase.ImportAsset(assetPath);
            if (AssetImporter.GetAtPath(assetPath) is TextureImporter importer)
            {
                importer.textureType = TextureImporterType.Sprite;
                importer.spriteImportMode = SpriteImportMode.Single;
                importer.spritePixelsPerUnit = 64;
                importer.alphaIsTransparency = true;
                importer.SaveAndReimport();
            }
        }

        private void AskCopilot()
        {
            _isBusy = true;
            _statusMessage = "Analyzing scene, selection, and scripts...";

            string selectedInfo = Selection.activeGameObject != null
                ? $"{Selection.activeGameObject.name} at {Selection.activeGameObject.transform.position}"
                : "None";

            string payload = JsonUtility.ToJson(new AssistRequestPayload
            {
                question = _assistQuestion,
                model = _modelOverride,
                thinkingLevel = _thinkingOverride,
                selectedObject = selectedInfo,
                sceneHierarchy = GetSceneHierarchySummary(),
                consoleErrors = string.Join("\n", RecentErrors),
                scriptsContext = CollectGeneratedScriptsContext()
            });

            PostJson($"{BridgeUrl}/assist", payload, res =>
            {
                _lastAssist = JsonUtility.FromJson<AssistResponse>(res);
                _isBusy = false;
                _statusMessage = "Solution ready. Click Apply Solution to update your project.";
                Repaint();
            }, err =>
            {
                _isBusy = false;
                _statusMessage = $"Error: {err}";
                Repaint();
            });
        }

        public static void PostJson(string url, string json, Action<string> onSuccess, Action<string> onError)
        {
            var req = new UnityWebRequest(url, "POST");
            byte[] bodyRaw = Encoding.UTF8.GetBytes(json);
            req.uploadHandler = new UploadHandlerRaw(bodyRaw);
            req.downloadHandler = new DownloadHandlerBuffer();
            req.SetRequestHeader("Content-Type", "application/json");

            var op = req.SendWebRequest();
            op.completed += _ =>
            {
                if (req.result == UnityWebRequest.Result.Success)
                    onSuccess?.Invoke(req.downloadHandler.text);
                else
                    onError?.Invoke(req.error);
                req.Dispose();
            };
        }

        [Serializable]
        private class BlueprintRequestPayload
        {
            public string prompt;
            public string model;
            public string thinkingLevel;
            public string dimensionMode;
        }

        [Serializable]
        private class SpriteRequestPayload
        {
            public string name;
            public string prompt;
        }

        [Serializable]
        private class AssistRequestPayload
        {
            public string question;
            public string model;
            public string thinkingLevel;
            public string selectedObject;
            public string sceneHierarchy;
            public string consoleErrors;
            public string scriptsContext;
        }
    }
}
