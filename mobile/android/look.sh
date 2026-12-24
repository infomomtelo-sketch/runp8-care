#!/usr/bin/env bash
# CI only: install the test build on an emulator, open it, take pictures.
set -eu
mkdir -p shots
adb shell settings put global hide_error_dialogs 1
adb shell 'echo "chrome --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line' || true
adb shell am set-debug-app --persistent com.android.chrome || true
adb install -r "$(find built -name '*debug.apk' | head -1)"
adb shell am start -W -n app.title22.mobile/com.google.androidbrowserhelper.trusted.LauncherActivity
sleep 4;  adb exec-out screencap -p > shots/1-opening.png
sleep 30; adb exec-out screencap -p > shots/2-open.png
adb shell dumpsys activity activities | grep -E 'ResumedActivity' | tee shots/on-top.txt
# What Chrome is showing inside the app, so the log alone shows whether Title22 opened.
adb forward tcp:9222 localabstract:chrome_devtools_remote || true
curl -s -m 10 http://localhost:9222/json | grep -E '"(title|url)"' | sed 's/^/SCREEN /' || true
adb shell uiautomator dump /sdcard/ui.xml || true
adb shell cat /sdcard/ui.xml 2>/dev/null | grep -oE '(text|content-desc)="[^"]+"' | sort -u | head -40 | sed 's/^/SCREEN /' || true
adb logcat -d -s AndroidRuntime:E | tee shots/crashes.txt
! grep -q 'Process: app.title22.mobile' shots/crashes.txt
