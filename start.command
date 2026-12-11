#!/bin/bash
# Double-click on a Mac to start HighFive.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then echo "Node.js 18+ is needed: https://nodejs.org"; read; exit 1; fi
(sleep 1.2; open http://localhost:4321) &
node server.js
