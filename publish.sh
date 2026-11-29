#!/usr/bin/env bash
# 一键发布：先把线上剧本数据拉回本地（防止用旧的 data 覆盖创作者刚改的内容）→ 再发布
set -e
cd /workspace
BASE="https://ab9abeaaf328e5c7e.app.workbuddy.host"
if curl -sf "$BASE/api/scripts?sharecode=<sharecode>" -o /tmp/remote_scripts.json; then
  if python3 -c "import json;d=json.load(open('/tmp/remote_scripts.json'));assert isinstance(d.get('scripts'),list)" 2>/dev/null; then
    cp /tmp/remote_scripts.json cloud/data/scripts.json
    echo "线上数据已同步到本地（v$(python3 -c "import json;print(json.load(open('/tmp/remote_scripts.json')).get('v'))")）"
  else
    echo "⚠ 线上数据格式异常，保留本地 data"
  fi
else
  echo "⚠ 线上不可达，保留本地 data"
fi
node /root/.codebuddy/skills/sites/scripts/publish.js --dir /workspace/cloud --language node --install-cmd "" --start-cmd "node server.js"
