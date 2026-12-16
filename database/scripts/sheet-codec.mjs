/**
 * Decoder for the Tencent Docs opendoc JSONP payload used by the snapshot.
 *
 * The API returns zlib-compressed protobuf-like blocks. Field numbers are treated
 * as plain integers because Tencent does not publish a schema; the two payload
 * shapes we need (shared string table + sparse cells) are handled below.
 */

import zlib from 'node:zlib'

function decodeVarint(data, i) { let shift=0,n=0; while(true){ if(i>=data.length) throw new Error('truncated varint'); const b=data[i++]; n |= (b & 0x7f) << shift; if(!(b & 0x80)) return [n,i]; shift+=7; if(shift>70) throw new Error('bad varint') } }
function walk(data){ const fields=[]; let i=0; const n=data.length; while(i<n){ const start=i; let key, v; try{ [key,i]=decodeVarint(data,i); }catch{ break } const fn=key>>3, wt=key&7; if(fn===0) break; try{ if(wt===0){ [v,i]=decodeVarint(data,i); fields.push([fn,wt,v]); } else if(wt===1){ if(i+8>n) break; v=data.subarray(i,i+8); i+=8; fields.push([fn,wt,v]); } else if(wt===5){ if(i+4>n) break; v=data.subarray(i,i+4); i+=4; fields.push([fn,wt,v]); } else if(wt===2){ let ln; [ln,i]=decodeVarint(data,i); if(i+ln>n) break; v=data.subarray(i,i+ln); i+=ln; fields.push([fn,wt,v]); } else break; }catch{ i=start; break } } return fields }

const FONT_NAMES=new Set(['Microsoft YaHei','Calibri','Calibri Light','Arial','Times New Roman','宋体','黑体','微软雅黑'])
const COLOR_RE=/^#?[0-9A-Fa-f]{6,8}$/
const DROPDOWN_RE=/\["[^"]+","([^"]+)"/
const URL_RE=/https?:\/\/[^\s\"<>]+/
function utf8(b){ try{ return b.toString('utf8') }catch{ return '' } }
function isStyleToken(s){ if(!s) return true; if(FONT_NAMES.has(s)) return true; if(COLOR_RE.test(s)) return true; if(s.length===8 && s.startsWith('FF') && /^[0-9A-Fa-f]+$/.test(s)) return true; return false }
function looksText(s){ if(!s||isStyleToken(s)) return false; if(s.startsWith('http://')||s.startsWith('https://')) return true; if(/[\u4e00-\u9fff]/.test(s)) return true; let printable=0; for(const ch of s){ if(ch>=' ' && ch<='~' || ch==='\n'||ch==='\r'||ch==='\t' || ch>='\u00a0') printable++ } return printable/Math.max(s.length,1)>0.85 && /[A-Za-z0-9]/.test(s) }
function extractRichText(blob){ const parts=[]; let url=''; const takeString=(buf)=>{ for(const [fn,wt,v] of walk(buf)){ if(fn===1&&wt===2) return utf8(v) } const s=utf8(buf); return looksText(s)?s:'' }; const walkRun=(buf)=>{ const fields=walk(buf); if(fields.length===0){ const s=utf8(buf); if(looksText(s)) parts.push(s); return } for(const [fn,wt,v] of fields){ if(wt!==2) continue; if(fn===3){ const text=takeString(v); if(looksText(text)){ if(text.startsWith('http')) url ||= text; else parts.push(text) } else walkRun(v) } else if(fn===7) walkRun(v); else if(fn===11){ const href=takeString(v); if(href.startsWith('http')) url ||= href } } }; walkRun(blob); const body=parts.join(''); if(url&&!body) return url; if(url&&!body.includes(url)) return body?`${body}\n${url}`:url; return body }
function sstPlainString(blob){ for(const [fn,wt,v] of walk(blob)){ if(fn===1&&wt===2) return utf8(v) } return utf8(blob) }
function decodeNumber(blob){ const fields=walk(blob); for(const [fn,wt,v] of fields){ if(wt===1 && v.length===8) return v.readDoubleLE(0); if(wt===0) return v } if(blob.length===9&&blob[0]===9) return blob.subarray(1,9).readDoubleLE(0); if(blob.length===8) return blob.readDoubleLE(0); return null }
function excelSerialToValue(n){ if(n==null) return null; if(n>20000&&n<80000&&Math.abs(n-Math.round(n))<1e-6){ const d=new Date(Date.UTC(1899,11,30)+Math.round(n)*86400000); return d.toISOString().slice(0,10) } if(Math.abs(n-Math.round(n))<1e-9) return Math.round(n); return n }
function parseSst(sstBlob){ const strings=[],rich=[],numbers=[],extras=[]; for(const [fn,wt,v] of walk(sstBlob)){ if(wt!==2) continue; if(fn===1) strings.push(sstPlainString(v)); else if(fn===2) rich.push(extractRichText(v)); else if(fn===3) numbers.push(decodeNumber(v)); else if(fn===6) extras.push(extractRichText(v)); else strings.push(sstPlainString(v)) } return {strings,rich,numbers,extras} }
function parseIdx(blob){ if(!blob||blob.length===0) return null; for(const [fn,wt,v] of walk(blob)){ if(fn===1&&wt===0) return v } return null }
function parseCells(cellRoot, strings, rich, numbers){ const grid=new Map(); let maxR=0,maxC=0; for(const [fn,wt,v] of walk(cellRoot)){ if(fn!==6||wt!==2) continue; const inner=walk(v); let row=0,col=0,payload=null; for(const [a,b,d] of inner){ if(a===1&&b===0) row=d; else if(a===2&&b===0) col=d; else if(a===3&&b===2) payload=d } if(!payload) continue; maxR=Math.max(maxR,row); maxC=Math.max(maxC,col); let cellType=null,idx=null,extra=null; for(const [a,b,d] of walk(payload)){ if(a===1&&b===0) cellType=d; else if(a===2&&b===2){ idx=parseIdx(d); if(idx==null&&d.length===0) idx=0 } else if(a===17&&b===2) extra=extractRichText(d) } let value=null,link=null; if(cellType===4){ if(idx!=null&&idx>=0&&idx<strings.length) value=strings[idx]; else if(extra){ const m=extra.match(DROPDOWN_RE); value=m?m[1]:extra } } else if(cellType===6){ if(idx!=null&&idx>=0&&idx<rich.length) value=rich[idx]; else if(idx!=null&&idx>=0&&idx<strings.length) value=strings[idx]; if(typeof value==='string'){ if(value.startsWith('http')) link=value; else { const m=value.match(URL_RE); if(m) link=m[0] } } } else if(cellType===2){ if(idx==null) value=null; else if(idx>=129 && (idx-129)<numbers.length){ const n=numbers[idx-129]; value=excelSerialToValue(n); if(typeof value==='number' && !(value>=0&&value<=5000) && !(n>20000&&n<80000)) value=null } else value=idx } else if(extra){ const m=extra.match(DROPDOWN_RE); value=m?m[1]:extra } if(value==null && extra){ const m=extra.match(DROPDOWN_RE); if(m) value=m[1] } if(value!=null && value!=='') grid.set(`${row},${col}`,{value,link}) } return {grid,maxR,maxC} }

function stripJsonp(raw){ const m=raw.match(/^[^(]+\(([\s\S]*)\);?\s*$/); if(!m) throw new Error('not jsonp'); return JSON.parse(m[1]) }
function parseSheetPayload(obj){
  const ccv=obj.clientVars.collab_client_vars;
  const tabs=ccv.header[0].d;
  const text0=ccv.initialAttributedText.text[0];
  const title=obj.clientVars.title||obj.clientVars.initialTitle||obj.bodyData?.initialTitle||'tencent-sheet';
  const padSub=ccv.padSubId;
  const blocks=text0.block_datas||[];
  const grid=new Map(); let maxR=0,maxC=0;
  if(blocks.length){
    const rel=zlib.inflateSync(Buffer.from(blocks[0].related_sheet,'base64'));
    const outer=walk(rel);
    const inner=walk(outer[0][2]);
    const cellBlobs=[];
    for(const [fn,wt,v] of inner){
      if(fn!==5||wt!==2) continue;
      let typeId=null,payload=null;
      for(const [a,b,d] of walk(v)){ if(a===1&&b===0) typeId=d; else if(b===2) payload=d }
      if(typeId===18 && payload && payload.length>0) cellBlobs.push(payload);
    }
    for(const cellBlob of cellBlobs){
      let sheetData=null;
      for(const [fn,wt,v] of walk(cellBlob)){ if(fn===19&&wt===2) sheetData=v }
      if(!sheetData) sheetData=cellBlob;
      let sstBlob=null;
      for(const [fn,wt,v] of walk(sheetData)){ if(fn===5&&wt===2) sstBlob=v }
      const {strings,rich,numbers}=parseSst(sstBlob||Buffer.alloc(0));
      const {grid:cells,maxR:r,maxC:c}=parseCells(sheetData, strings, rich, numbers);
      for(const [k,val] of cells){ grid.set(k,val) }
      if(r>maxR) maxR=r; if(c>maxC) maxC=c;
    }
  }
  return {title,tabs,padSub,grid,maxR,maxC};
}

export { walk, parseSheetPayload, stripJsonp }
