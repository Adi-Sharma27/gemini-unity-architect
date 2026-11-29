# Gemini Unity Architect v2 (Windows Bridge + Unity Editor Plugin)

Connects Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `gemini-3.8-flash`) with configurable thinking (`LOW`, `MEDIUM`, `HIGH`, `XHIGH`) and `gemini-nano-banana-2.1` sprites directly into every Unity project.

## Features Included
1. **Automated Unity PlayMode Test Runner & Runtime Error Auto-Fix:** Automatically runs a 5-second PlayMode verification pass after scene generation, catches any runtime `NullReferenceException` or component errors, sends stack traces + scene hierarchy to Gemini 4 Hydrogen, and patches scripts automatically.
2. **2D & 3D + URP + ProBuilder Level Generation:** Generates 2D sprite games or 3D levels with Unity Primitives, procedural/ProBuilder Ramps & Stairs, URP Lit / Standard `.mat` materials, and 3D Rigidbodies/Colliders.
3. **Direct Nano Banana 2.1 PNG Sprite Pipeline:** Downloads AI-generated PNG sprites directly from `gemini-nano-banana-2.1`, strips solid background corners into clean alpha transparency, and imports them as Unity `Sprite` assets.
4. **GitHub Actions Windows `.exe` CI/CD:** Includes `.github/workflows/build-windows.yml` to compile a standalone portable Windows `.exe` automatically on GitHub.

## Building on GitHub Actions
1. Create a new repository on GitHub and upload all files from this ZIP package (including the `.github/workflows/build-windows.yml` folder).
2. Open the **Actions** tab in your GitHub repository -> select **Build Windows EXE (Gemini Unity Architect)** -> click **Run workflow** (or push any commit).
3. Download `GeminiUnityArchitect-Windows-EXE` from the workflow run's **Artifacts** section.
