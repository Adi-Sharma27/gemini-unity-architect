# Gemini Unity Architect v3 (Installed Windows App + Unity Editor Bridge)

## What's New in v3
1. **Real Windows Installer (`Gemini Unity Architect Setup 3.0.0.exe`):** Installs properly onto Windows (allowing `C:\` or `D:\` install directory selection, Desktop & Start Menu shortcuts, Windows Apps & Features registration, System Tray background service, and optional auto-launch on Windows startup) instead of running as a temporary portable executable.
2. **Explicit "Connect with Unity" Discovery & Folder Browser:**
   - Scans Unity Hub (`projects-v1.json` / `projects.json`), Windows Registry (`HKCU\Software\Unity Technologies\Unity Editor 5.x`), and `C:\` / `D:\` project directories automatically.
   - Includes a **Browse Unity Project / Workspace Folder** picker so you can select any individual Unity project or a parent workspace folder (e.g. `D:\UnityProjects`) to link every project inside it at once.
3. **Full 2D/3D/URP + ProBuilder Generation, Nano Banana 2.1 PNG Sprites & 5s Automated PlayMode Tester.**

## Building the Windows Installer on GitHub Actions
1. Upload all files from this ZIP (including `.github/workflows/build-windows.yml`) to your GitHub repository.
2. Open **Actions** -> **Build Windows Installer (Gemini Unity Architect)** -> **Run workflow**.
3. Download **`GeminiUnityArchitect-Windows-Installer`** from **Artifacts**, run the Setup `.exe` to install the app on your PC, click **Connect with Unity**, and open Unity!
