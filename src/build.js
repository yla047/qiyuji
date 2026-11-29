/* 一份源码 → 三个产物：dist/player、dist/creator、合一版 mystery-platform-v3.html */
const fs=require('fs'),path=require('path');
const root=path.resolve(__dirname,'..');
let src=fs.readFileSync(path.join(__dirname,'platform.src.html'),'utf8');
const art=fs.readFileSync(path.join(__dirname,'dali-art.json'),'utf8');
src=src.replace('__DALI_ART__',art);
src=src.replace('__SHENWEI_ART__',fs.readFileSync(path.join(__dirname,'shenwei-art.json'),'utf8'));
function out(mode,title,dir,file){
  let h=src.replace("const APP_MODE='both';",`const APP_MODE='${mode}';`)
           .replace(/<title>.*?<\/title>/,`<title>${title}</title>`);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,file),h);
  console.log(mode.padEnd(8),(h.length/1024).toFixed(1),'KB →',path.join(dir,file));
}
out('both','奇遇记',root,'mystery-platform-v3.html');
out('player','奇遇记',path.join(root,'dist','player'),'index.html');
out('creator','奇遇记 · 创作者端',path.join(root,'dist','creator'),'index.html');
