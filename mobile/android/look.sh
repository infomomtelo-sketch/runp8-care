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
# What is on the screen, as text, so the log alone shows whether Title22 opened.
adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || true
adb shell cat /sdcard/ui.xml | grep -oE '(text|content-desc)="[^"]+"' | sort -u | head -60 | sed 's/^/SCREEN /' || true
adb logcat -d -s AndroidRuntime:E | tee shots/crashes.txt
! grep -q 'app.title22.mobile' shots/crashes.txt
