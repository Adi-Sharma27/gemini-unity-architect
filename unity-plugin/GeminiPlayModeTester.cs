using System;
using System.Collections.Generic;
using UnityEditor;
using UnityEngine;

namespace GeminiArchitect
{
    [InitializeOnLoad]
    public static class GeminiPlayModeTester
    {
        private static bool _isTesting;
        private static double _testStartTime;
        private const double TestDurationSeconds = 5.0;
        private static readonly List<string> RuntimeErrors = new List<string>();

        static GeminiPlayModeTester()
        {
            EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
            EditorApplication.update += OnEditorUpdate;
            Application.logMessageReceived += OnRuntimeLogReceived;
        }

        public static void StartAutomatedPlayTest()
        {
            if (EditorApplication.isPlaying || EditorApplication.isCompiling) return;

            RuntimeErrors.Clear();
            _isTesting = true;
            _testStartTime = EditorApplication.timeSinceStartup;
            Debug.Log("[Gemini PlayMode Tester] Starting 5-second automated runtime verification...");
            EditorApplication.isPlaying = true;
        }

        private static void OnRuntimeLogReceived(string condition, string stackTrace, LogType type)
        {
            if (!_isTesting || !EditorApplication.isPlaying) return;
            if (type == LogType.Error || type == LogType.Exception)
            {
                string entry = $"{condition}\n{stackTrace}";
                if (!RuntimeErrors.Contains(entry))
                    RuntimeErrors.Add(entry);
            }
        }

        private static void OnEditorUpdate()
        {
            if (!_isTesting || !EditorApplication.isPlaying) return;

            double elapsed = EditorApplication.timeSinceStartup - _testStartTime;
            if (elapsed >= TestDurationSeconds || RuntimeErrors.Count > 0)
            {
                EditorApplication.isPlaying = false;
            }
        }

        private static void OnPlayModeStateChanged(PlayModeStateChange state)
        {
            if (!_isTesting) return;

            if (state == PlayModeStateChange.EnteredPlayMode)
            {
                _testStartTime = EditorApplication.timeSinceStartup;
            }
            else if (state == PlayModeStateChange.EnteredEditMode)
            {
                _isTesting = false;

                if (RuntimeErrors.Count == 0)
                {
                    SessionState.SetInt(GeminiArchitectWindow.PlayTestRepairAttemptsKey, 0);
                    Debug.Log("[Gemini PlayMode Tester] PASSED: Zero runtime errors detected!");
                    return;
                }

                int attempts = SessionState.GetInt(GeminiArchitectWindow.PlayTestRepairAttemptsKey, 0);
                if (attempts >= 3)
                {
                    Debug.LogWarning("[Gemini PlayMode Tester] Max auto-repair attempts reached. Check Console.");
                    return;
                }

                SessionState.SetInt(GeminiArchitectWindow.PlayTestRepairAttemptsKey, attempts + 1);
                string joinedErrors = string.Join("\n---\n", RuntimeErrors);
                Debug.LogWarning($"[Gemini PlayMode Tester] Caught {RuntimeErrors.Count} runtime error(s). Requesting AI auto-patch (Attempt {attempts + 1}/3)...");

                // Queue re-test after recompile completes
                System.IO.File.WriteAllText(GeminiArchitectWindow.RunPlayTestFlagPath, "1");
                GeminiArchitectWindow.RequestAutoFix(
                    "Fix all runtime exceptions/errors caught during automated Unity PlayMode execution so the game runs cleanly without NullReferenceExceptions or missing references.",
                    joinedErrors
                );
            }
        }
    }
}
