#!/bin/sh
set -eu
Xvfb :99 -screen 0 800x600x24 -nolisten tcp &
x11vnc -display :99 -loop -localhost -viewonly -nopw -forever -shared &
exec websockify --web /usr/share/novnc 127.0.0.1:7900 127.0.0.1:5900
