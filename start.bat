@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

if not defined IMG2TEXT_PYTHON set "IMG2TEXT_PYTHON=.venv\Scripts\python.exe"
if not exist "%IMG2TEXT_PYTHON%" (
    echo Run python -m venv .venv and install requirements.txt first.
    popd
    exit /b 1
)

if exist "%~dp0.gpu-runtime\onnxruntime\__init__.py" set "PYTHONPATH=%~dp0.gpu-runtime;%PYTHONPATH%"

"%IMG2TEXT_PYTHON%" -m app.main
set "result=%errorlevel%"
popd
exit /b %result%
