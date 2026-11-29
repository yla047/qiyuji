#!/usr/bin/env bash
# 一键：构建 → 语法自检 → 同步静态目录到云端服务目录
# 发布用 publish.sh（会先拉线上数据再发）
set -e
cd /workspace
node src/build.js >/dev/null
cp mystery-platform-v3.html dist/site/index.html
cp dist/player/index.html dist/site/player.html
cp dist/creator/index.html dist/site/creator.html
# 语法自检：三份产物里的内联脚本都必须能过 node --check，否则中止
python3 - <<'EOF'
import re,subprocess,sys
for f in ['index','player','creator']:
    h=open(f'/workspace/dist/site/{f}.html',encoding='utf-8').read()
    for n,s in enumerate(re.findall(r'<script>(.*?)</script>',h,re.S)):
        p=f'/tmp/_chk_{f}_{n}.js';open(p,'w',encoding='utf-8').write(s)
        r=subprocess.run(['node','--check',p],capture_output=True,text=True)
        if r.returncode: print(f'✗ {f}.html 第 {n} 段脚本语法错误:\n{r.stderr}'); sys.exit(1)
print('✓ 脚本语法检查通过')
EOF
mkdir -p cloud/public cloud/data
cp dist/site/index.html dist/site/player.html dist/site/creator.html cloud/public/
echo "synced → cloud/public"
