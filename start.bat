@echo off
setlocal EnableExtensions
title NEXUS Platform Launcher

cd /d "%~dp0"

echo ========================================================
echo   NEXUS - AI Software Engineering Intelligence Platform
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 goto :no_node
where npm >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "apps\api\.env" goto :missing_env

if exist "node_modules" goto :check_mongo
echo [1/4] Installing workspace dependencies...
call npm install
if errorlevel 1 goto :install_failed

:check_mongo
echo [1/4] Checking MongoDB (127.0.0.1:27017)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 27017); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :mongo_ok
echo       MongoDB is not listening on 27017. Attempting to start MongoDB service...
net start MongoDB >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Sleep -Seconds 2; try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 27017); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :mongo_ok
echo [WARN] Could not start MongoDB automatically. Please ensure MongoDB is running on 127.0.0.1:27017.
goto :check_ollama

:mongo_ok
echo       MongoDB is running on port 27017.

:check_ollama
echo [2/4] Checking Ollama AI runtime (127.0.0.1:11434)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 11434); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :ollama_ok
where ollama >nul 2>nul
if errorlevel 1 goto :ollama_missing
echo       Starting Ollama server...
start "Ollama Server" /min cmd /c "ollama serve"
powershell -NoProfile -ExecutionPolicy Bypass -Command "for ($i = 0; $i -lt 15; $i++) { try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 11434); $c.Close(); exit 0 } catch { Start-Sleep -Seconds 1 } }; exit 1"
if not errorlevel 1 goto :ollama_ok
echo [WARN] Ollama did not respond on 11434 yet. AI features may report degraded until Ollama finishes starting.
goto :check_api

:ollama_missing
echo [WARN] 'ollama' CLI not found in PATH. AI features require Ollama on 127.0.0.1:11434.
goto :check_api

:ollama_ok
echo       Ollama is running on port 11434.

:check_api
echo [3/4] Checking NEXUS API server (port 4000)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 4000); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :api_already
echo       Starting NEXUS API in a new window...
start "NEXUS API (Port 4000)" cmd /k "cd /d ""%~dp0"" && npm run dev --workspace @nexus/api"
goto :check_web

:api_already
echo       NEXUS API is already running on port 4000.

:check_web
echo [4/4] Checking NEXUS Web UI (port 5173)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:5173/' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if not errorlevel 1 goto :web_already
echo       Starting NEXUS Web UI in a new window...
start "NEXUS Web (Port 5173)" cmd /k "cd /d ""%~dp0"" && npm run dev --workspace @nexus/web"
goto :wait_ready

:web_already
echo       NEXUS Web UI is already running on port 5173.

:wait_ready
echo.
echo Waiting for NEXUS services to become ready...
powershell -NoProfile -ExecutionPolicy Bypass -Command "for ($i = 0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:5173/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; Start-Sleep -Seconds 1 }; exit 1"
if errorlevel 1 goto :ready_warn

echo.
echo ========================================================
echo   NEXUS is UP and RUNNING!
echo   Web UI:  http://localhost:5173
echo   API:     http://127.0.0.1:4000/api/health
echo ========================================================
start "" "http://localhost:5173"
echo.
pause
exit /b 0

:ready_warn
echo.
echo [WARN] Services are still starting up. Check the NEXUS API / Web windows, then open:
echo        http://localhost:5173
start "" "http://localhost:5173"
echo.
pause
exit /b 0

:no_node
echo [ERROR] Node.js and npm are required on PATH.
pause
exit /b 1

:missing_env
echo [ERROR] Missing apps\api\.env. Copy apps\api\.env.example to apps\api\.env and configure it first.
pause
exit /b 1

:install_failed
echo [ERROR] npm install failed.
pause
exit /b 1
