@echo off
setlocal
cd /d "%~dp0"
call npm ci || goto :fail
call npm run typecheck || goto :fail
call npm test || goto :fail
node setup.mjs %* || goto :fail
pause
exit /b 0
:fail
echo Setup did not complete. See the error above.
pause
exit /b 1
