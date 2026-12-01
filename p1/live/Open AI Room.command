#!/bin/zsh -f
cd -- "${0:A:h}" || exit 1
node_bin=$(command -v node)
if [[ -z "$node_bin" && -x /opt/homebrew/bin/node ]]; then node_bin=/opt/homebrew/bin/node; fi
if [[ -z "$node_bin" ]]; then print '此入口需要本机已有的 Node.js。'; exit 1; fi
exec "$node_bin" start.mjs --open
