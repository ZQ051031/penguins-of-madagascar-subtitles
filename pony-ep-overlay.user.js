// ==UserScript==
// @name         Pony Subtitle Overlay · ep 精确匹配
// @namespace    local.bilibili.pony-ep-overlay
// @version      3.2.0
// @description  本地 SRT 整季导入、ep ID 映射、分段校时与中文字幕遮挡；不下载视频、不联网传字幕
// @author       Tuu0617 (original), local adaptation
// @license      MIT
// @match        https://www.bilibili.com/bangumi/play/ep*
// @match        https://www.bilibili.com/bangumi/play/ss*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// @updateURL    none
// @downloadURL  none
// ==/UserScript==

/*
 * Based on Pony Subtitle Overlay 3.0.0 by Tuu0617 (MIT).
 * Original: https://greasyfork.org/scripts/586628-pony-subtitle-overlay
 * Copyright (c) 2026 tong shen
 * Copyright (c) 2026 Tuu0617 and contributors.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

(() => {
  'use strict';
  const DB = 'pony-ep-subtitles-v1';
  const PREF = 'pony-ep-settings-v1';
  const DEFAULTS = {fontSize: 30, bottom: 4, visible: true, mask: true, maskHeight: 16, maskBottom: 0, delays: {}};
  let settings;
  try { settings = {...DEFAULTS, ...JSON.parse(localStorage.getItem(PREF) || '{}')}; }
  catch { settings = {...DEFAULTS, delays: {}}; }
  if (!settings.delays || typeof settings.delays !== 'object') settings.delays = {};
  let video, player, layer, textBox, maskBox, toggle, panel, statusBox, delayInput;
  let observer, mediaEvents, loadedEp = '', loadSerial = 0, cues = [], maxEnd = [];
  let record = null, status = '尚未加载字幕', lastText = '', lastTime = NaN;
  const currentEp = () => location.pathname.match(/\/ep(\d+)(?:\/|$)/)?.[1] || '';
  const epKey = value => String(value).replace(/^ep/i, '');
  const el = (tag, text, style = {}) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    Object.assign(node.style, style);
    return node;
  };
  const save = () => localStorage.setItem(PREF, JSON.stringify(settings));
  function say(message) {
    status = message;
    if (statusBox) statusBox.textContent = `ep${currentEp() || '未识别'} · ${status}`;
    if (toggle) toggle.title = status;
  }
  function report(error) { console.warn('[Pony ep]', error); say(`未完成：${error.message || error}`); }

  async function database() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('episodes', {keyPath: 'ep'});
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function dbAction(mode, action) {
    const db = await database();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('episodes', mode);
        let result;
        const req = action(tx.objectStore('episodes'));
        if (req) req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('字幕库写入失败'));
      });
    } finally { db.close(); }
  }
  function parseTime(value) {
    const m = value.trim().match(/^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3})(?:\s|$)/);
    return m ? +m[1]*3600 + +m[2]*60 + +m[3] + +m[4]/1000 : NaN;
  }
  function parseSRT(content) {
    const result = [];
    for (const block of content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/)) {
      const lines = block.split('\n');
      const i = lines.findIndex(x => x.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->');
      const start = parseTime(a || ''), end = parseTime(b || '');
      // 只显示文本，绝不执行字幕里的 HTML/脚本。
      const text = lines.slice(i+1).join('\n').replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
      if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) result.push({start, end, text});
    }
    return result.sort((a,b) => a.start-b.start);
  }
  function segmentCues(segment) {
    const shift = segment.shift ?? 0, scale = segment.scale ?? 1;
    const from = segment.from ?? 0, to = segment.to ?? Infinity;
    if (![shift, scale, from].every(Number.isFinite) || scale <= 0 || scale > 4 || from < 0 || !(to > from)) throw Error('分段时间参数无效');
    return parseSRT(segment.content).filter(c => c.end > from && c.start < to).map(c => ({
      start: Math.max(c.start, from)*scale + shift,
      end: Math.min(c.end, to)*scale + shift, text: c.text
    })).filter(c => c.end > 0);
  }
  function resetCues() {
    record = null; cues = []; maxEnd = []; lastText = ''; lastTime = NaN;
    if (textBox) textBox.textContent = '';
    if (maskBox) maskBox.style.display = 'none';
  }
  async function loadEpisode(force = false) {
    const ep = currentEp();
    if (!force && ep === loadedEp) return;
    loadedEp = ep;
    const serial = ++loadSerial;
    resetCues();
    if (layer) layer.dataset.ep = ep;
    say(ep ? '读取本地字幕库…' : '请打开具体集数的 ep 链接');
    if (delayInput) delayInput.value = String(settings.delays[ep] || 0);
    if (!ep) return;
    try {
      const found = await dbAction('readonly', store => store.get(ep));
      // 切集期间旧的异步读库结果不能覆盖新一集。
      if (serial !== loadSerial || ep !== currentEp()) return;
      if (!found) { say('没有匹配字幕；不会沿用上一集'); return; }
      record = found;
      cues = found.segments.flatMap(segmentCues).sort((a,b) => a.start-b.start);
      let latest = -Infinity;
      maxEnd = cues.map(c => (latest = Math.max(latest, c.end)));
      say(`${found.label || found.segments.map(s=>s.file).join(' + ')} · ${cues.length} 条${found.testOnly ? '【功能测试】' : ''}`);
      render(true);
    } catch (error) { if (serial === loadSerial) { resetCues(); report(error); } }
  }

  async function importFiles(files, bindCurrent, folder = false) {
    if (folder) {
      const manifests = files.filter(f => f.name === '三季映射.json');
      if (manifests.length !== 1 || manifests[0].webkitRelativePath?.split('/').length !== 2) {
        throw Error('请选择直接包含「三季映射.json」的整个字幕导入包文件夹，不要选单季或仓库顶层。');
      }
      // 文件夹选择器同时返回说明文件等；只读取本次导入的字幕及指定映射。
      files = files.filter(f => f === manifests[0] || /\.srt$/i.test(f.name));
    }
    if (!files.length) return;
    const boundEp = currentEp();
    if (files.length > 500 || files.reduce((sum,f)=>sum+f.size, 0) > 64*1024*1024) throw Error('一次最多 500 个文件、64 MB');
    const texts = new Map(); let manifest, hasManifest = false;
    for (const file of files) {
      if (file.size > 10*1024*1024) throw Error(`${file.name} 超过 10 MB`);
      if (/\.json$/i.test(file.name)) {
        if (hasManifest) throw Error('一次只能选择一份映射 JSON');
        hasManifest = true;
        manifest = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
      } else if (/\.srt$/i.test(file.name)) {
        // webkitRelativePath 首段是用户选中的文件夹名，不属于映射路径。
        const path = (folder ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name).normalize('NFC');
        if (!path || texts.has(path)) throw Error(`重复或无效的字幕路径：${path}`);
        const content = await file.text();
        if (!parseSRT(content).length) throw Error(`无法解析 SRT：${path}（请使用 UTF-8）`);
        texts.set(path, content);
      }
    }
    let mapping = manifest?.episodes;
    if (bindCurrent) {
      if (!boundEp || texts.size !== 1) throw Error('绑定本集需要一个 SRT 和有效的 ep 链接');
      mapping = {[boundEp]: [{file: [...texts.keys()][0]}]};
    }
    if (!mapping && !hasManifest) {
      mapping = {};
      for (const file of texts.keys()) {
        const m = file.match(/^ep(\d+)\.srt$/i);
        if (!m) throw Error('普通 S01E01 命名不能确认故事顺序。请同时选择映射 JSON，或使用已核对的 ep数字.srt 文件');
        mapping[m[1]] = [{file}];
      }
    }
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw Error('映射格式错误：缺少有效的 episodes 表');
    const records = [], used = new Set(), ids = new Set();
    for (const [rawEp, entry] of Object.entries(mapping)) {
      const ep = epKey(rawEp), segs = Array.isArray(entry) ? entry : entry.segments;
      if (!/^\d+$/.test(ep) || ids.has(ep) || !Array.isArray(segs) || !segs.length || segs.length > 20) throw Error(`映射条目无效：${rawEp}`);
      ids.add(ep);
      const segments = segs.map(s => {
        const path = typeof s?.file === 'string' ? s.file.normalize('NFC') : '';
        if (!path || !texts.has(path)) throw Error(`缺少字幕文件：${s?.file ?? '映射未指定文件'}${!folder && path.includes('/') ? '；分季版请使用「导入字幕文件夹」' : ''}`);
        const segment = {file:s.file, content:texts.get(path), shift:s.shift??0, scale:s.scale??1, from:s.from??0, to:s.to??null};
        if (!segmentCues(segment).length) throw Error(`分段没有字幕：${s.file}`);
        used.add(path); return segment;
      });
      records.push({ep, segments, label: entry.label || '', testOnly:manifest?.testOnly === true, updatedAt:Date.now()});
    }
    if (!records.length) throw Error('没有可导入的字幕');
    if (folder && used.size !== texts.size) {
      const extra = [...texts.keys()].find(path => !used.has(path));
      throw Error(`字幕与映射不是同一套，映射未引用：${extra}。未导入任何字幕。`);
    }
    const old = await dbAction('readonly', store=>store.getAll());
    const replaced = old.filter(r=>ids.has(r.ep));
    if (replaced.length && !confirm(`将替换 ${replaced.length} 集已有外挂字幕。原始磁盘文件不变，继续？`)) return;
    await dbAction('readwrite', store=>{ for(const r of records) store.put(r); });
    await loadEpisode(true);
    if (panel) panel.querySelector('[data-import-status]').textContent = `已保存 ${records.length} 集（${used.size} 个 SRT）；${texts.size-used.size} 个未引用文件未导入。刷新、重开及切集均从本地字幕库读取。`;
  }
  function chooseFiles(bindCurrent, folder = false) {
    const input = el('input');
    input.type = 'file'; input.accept = bindCurrent ? '.srt' : '.srt,.json'; input.multiple = !bindCurrent;
    if (folder) {
      if (!('webkitdirectory' in input)) { report(Error('此浏览器不支持选择文件夹，请使用 Chrome。')); return; }
      input.webkitdirectory = true;
    }
    input.style.display = 'none';
    (document.fullscreenElement || document.body).append(input);
    input.addEventListener('change', async () => {
      try { await importFiles([...input.files], bindCurrent, folder); } catch(e) { report(e); }
      finally { input.remove(); }
    }, {once:true});
    input.addEventListener('cancel', ()=>input.remove(), {once:true}); input.click();
  }

  function displayedVideoRect() {
    const r = video.getBoundingClientRect();
    if (!video.videoWidth || !video.videoHeight) return r;
    const ratio = video.videoWidth/video.videoHeight;
    const width = Math.min(r.width, r.height*ratio), height = width/ratio;
    return {left:r.left+(r.width-width)/2, top:r.top+(r.height-height)/2, width, height};
  }
  function layout() {
    if (!video || !layer || !player) return;
    const r = displayedVideoRect(), p = player.getBoundingClientRect();
    Object.assign(layer.style, {left:`${r.left-p.left}px`, top:`${r.top-p.top}px`, width:`${r.width}px`, height:`${r.height}px`});
    textBox.style.fontSize = `${Math.max(14, Math.min(64, settings.fontSize*r.width/1100))}px`;
    textBox.style.bottom = `${settings.bottom}%`;
    maskBox.style.height = `${settings.maskHeight}%`;
    maskBox.style.bottom = `${settings.maskBottom}%`;
    render(true);
  }
  function render(force=false) {
    if (!video || !textBox) return;
    const ep = currentEp();
    if (ep !== loadedEp) { loadEpisode(); return; }
    const time = video.currentTime - (Number(settings.delays[ep]) || 0);
    if (!force && time === lastTime) return;
    lastTime = time;
    const matches=[];
    let low=0, high=cues.length;
    while(low<high) { const mid=(low+high)>>1; if(cues[mid].start<=time) low=mid+1; else high=mid; }
    for(let i=low-1;i>=0 && maxEnd[i]>time;i--) if(cues[i].end>time) matches.unshift(cues[i].text);
    const text = settings.visible ? [...new Set(matches)].join('\n') : '';
    if(text !== lastText) { textBox.textContent=text; lastText=text; }
    maskBox.style.display = settings.visible && settings.mask && record ? 'block' : 'none';
  }
  function makePlayerUI() {
    layer = el('div'); layer.id='pony-ep-overlay'; layer.dataset.ep=loadedEp;
    Object.assign(layer.style,{position:'absolute',pointerEvents:'none',zIndex:'40',overflow:'hidden'});
    maskBox=el('div',undefined,{position:'absolute',left:'0',width:'100%',background:'#000',display:'none'});
    maskBox.id='pony-ep-mask';
    textBox=el('div',undefined,{position:'absolute',left:'4%',width:'92%',textAlign:'center',color:'#fff',fontFamily:'Arial, Helvetica, sans-serif',fontWeight:'500',lineHeight:'1.25',whiteSpace:'pre-line',overflowWrap:'break-word',textShadow:'-1px -1px 2px #000, 1px -1px 2px #000, -1px 1px 2px #000, 1px 1px 2px #000, 0 2px 5px #000'});
    textBox.id='pony-ep-text';
    layer.append(maskBox,textBox); player.append(layer);
    toggle=button('英文字幕', showPanel); toggle.id='pony-ep-open';
    Object.assign(toggle.style,{position:'absolute',right:'16px',top:'16px',zIndex:'80',fontSize:'12px',opacity:'.85'});
    player.append(toggle);
  }
  function locatePlayer() {
    const nextVideo=document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
    const nextPlayer=document.querySelector('.bpx-player-container');
    if (!nextVideo || !nextPlayer) return;
    if (video === nextVideo && player === nextPlayer && layer?.isConnected) return;
    observer?.disconnect(); mediaEvents?.abort(); layer?.remove(); toggle?.remove();
    video=nextVideo; player=nextPlayer; lastText=''; lastTime=NaN;
    makePlayerUI(); mediaEvents=new AbortController();
    for(const name of ['timeupdate','seeking','seeked','play','pause','loadedmetadata','ratechange','resize']) video.addEventListener(name,()=>{layout();render(true);},{signal:mediaEvents.signal});
    observer=new ResizeObserver(layout); observer.observe(video); observer.observe(player); layout();
  }
  function button(text, action) {
    const b=el('button',text,{background:'#263c50',color:'#fff',border:'1px solid #607080',borderRadius:'6px',padding:'7px 10px',cursor:'pointer',fontFamily:'system-ui'});
    b.type='button'; b.addEventListener('click',action); return b;
  }
  function showPanel() {
    if(panel?.isConnected) { panel.remove(); panel=null; return; }
    panel=el('section',undefined,{position:'fixed',right:'20px',top:'90px',zIndex:'2147483647',background:'#171d25',color:'#fff',padding:'16px',width:'350px',maxWidth:'90vw',maxHeight:'75vh',overflow:'auto',borderRadius:'10px',boxShadow:'0 4px 24px #0008',font:'14px/1.6 system-ui',textAlign:'left'});
    panel.id='pony-ep-panel'; panel.setAttribute('aria-label','英文外挂字幕设置');
    const header=el('div','Pony · 英文外挂字幕',{fontWeight:'700',marginBottom:'8px'});
    const close=button('关闭',()=>{panel.remove();panel=null;}); close.style.float='right'; header.append(close); panel.append(header);
    statusBox=el('p'); statusBox.id='pony-ep-status'; panel.append(statusBox); say(status);
    const actions=el('div',undefined,{display:'flex',gap:'8px',flexWrap:'wrap',marginBottom:'8px'});
    actions.append(button('导入字幕文件夹',()=>chooseFiles(false,true)),button('导入整季 SRT＋映射',()=>chooseFiles(false)),button('绑定本集 SRT',()=>chooseFiles(true)),button('重新匹配',()=>loadEpisode(true)));
    panel.append(actions);
    const result=el('p','按 ep ID 精确匹配；不猜 S01E01 的故事顺序。',{fontSize:'12px',color:'#b9c8d6'}); result.dataset.importStatus=''; panel.append(result);
    const number=(label,value,min,max,step,action)=>{
      const row=el('label',label,{display:'flex',justifyContent:'space-between',alignItems:'center',margin:'8px 0',gap:'8px'});
      const input=el('input'); input.type='number'; input.value=String(value); input.min=String(min);input.max=String(max);input.step=String(step);input.setAttribute('aria-label',label);
      Object.assign(input.style,{width:'84px',padding:'4px',color:'#111',background:'#fff',borderRadius:'3px'});
      input.addEventListener('change',()=>{const v=Number(input.value); if(Number.isFinite(v)&&v>=min&&v<=max){action(v);save();layout();}}); row.append(input);panel.append(row);return input;
    };
    const checkbox=(label,key)=>{
      const row=el('label',label,{display:'flex',justifyContent:'space-between',margin:'8px 0'}); const input=el('input');input.type='checkbox';input.checked=settings[key];input.setAttribute('aria-label',label);
      input.addEventListener('change',()=>{settings[key]=input.checked;save();render(true);});row.append(input);panel.append(row);
    };
    checkbox('显示英文字幕','visible'); checkbox('黑条遮挡原字幕','mask');
    number('字号（随画面缩放）',settings.fontSize,12,64,1,v=>settings.fontSize=v);
    number('字幕距画面底部 %',settings.bottom,0,70,.5,v=>settings.bottom=v);
    number('遮挡条高度 %',settings.maskHeight,0,45,.5,v=>settings.maskHeight=v);
    number('遮挡条距底部 %',settings.maskBottom,0,60,.5,v=>settings.maskBottom=v);
    delayInput=number('本集延后秒数（负数提前）',settings.delays[currentEp()]||0,-7200,7200,.1,v=>settings.delays[currentEp()]=v);
    panel.append(el('p','白色文字＋黑色描边；校时按每集保存。遮挡会盖住部分画面，无法还原被中文字幕覆盖的像素。',{fontSize:'12px',color:'#b9c8d6'}));
    panel.append(button('移除功能测试字幕',async()=>{
      const all=await dbAction('readonly',s=>s.getAll());const test=all.filter(r=>r.testOnly);
      await dbAction('readwrite',s=>{for(const r of test)s.delete(r.ep);});await loadEpisode(true);result.textContent=`已移除 ${test.length} 集测试字幕，正式字幕不变。`;
    }));
    (document.fullscreenElement || document.body).append(panel);
  }
  document.addEventListener('fullscreenchange',()=>{if(panel?.isConnected)(document.fullscreenElement||document.body).append(panel);layout();});
  window.addEventListener('resize',layout);
  if(typeof GM_registerMenuCommand==='function') GM_registerMenuCommand('英文字幕：整季导入 / 匹配 / 外观',showPanel);
  locatePlayer(); loadEpisode(true);
  setInterval(()=>{locatePlayer();loadEpisode();},500);
  function tick(){render();requestAnimationFrame(tick);} requestAnimationFrame(tick);
})();
