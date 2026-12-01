/**
 * Modelo de previsão do Monitor Hidrológico do Itajaí-Mirim.
 * É o mesmo arquivo no site (index.html) e no coletor (coletor.mjs), que roda o modelo
 * a cada coleta e guarda as previsões para medir o acerto depois.
 * Sem dependências: só JavaScript padrão.
 */
/* ============================ CONFIGURAÇÃO ============================ */
const DEFAULT_CHAIN=[
  // VR e BT: cotas derivadas das oficiais de Brusque pelas cheias medidas (ver SDC_NIVEL em coletor.mjs)
  {id:'VR',nome:'Vidal Ramos',sensor:'DCSC-00024',lat:-27.3855,lon:-49.3581,base:2.5,att:3.5,alr:4.25,emg:4.75,cn:68,tp:6,k:2.0,up:null,alpha:0,lag:0,rain:['CAB','VR']},
  {id:'BT',nome:'Botuverá',sensor:'DCSC-00018',lat:-27.1862,lon:-49.1206,base:3.0,att:4.9,alr:6.1,emg:6.9,cn:70,tp:8,k:2.0,up:'VR',alpha:0.8,lag:6,rain:['BT']},
  // BQ: CN e k calibrados em nov/2026 com o teste dos últimos 90 dias (calibrar.mjs): erro do pico das cheias de 83 para 69 cm
  {id:'BQ',nome:'Brusque',sensor:'DCSC-00019',lat:-27.098,lon:-48.917,base:1.5,att:3.5,alr:5,emg:6,cn:80,tp:10,k:1.84,up:'BT',alpha:0.9,lag:4,rain:['GB','BQ']},
  {id:'LM',nome:'Itajaí · Limoeiro',sensor:'DC10',lat:-27.0335,lon:-48.8614,base:3.5,att:8,alr:9,emg:10,cn:72,tp:10,k:1.4,up:'BQ',alpha:1.0,lag:3,rain:['BQ','IT']},
  {id:'IC',nome:'Itajaí · Canal Retificado',sensor:'DC03',lat:-26.9118,lon:-48.7192,base:0.4,att:1.48,alr:1.85,emg:2.5,cn:75,tp:12,k:0.45,up:'LM',alpha:1.0,lag:5,rain:['IT'],tide:0.8,tideLag:1,tideAuto:1,acu:0.5},
];
const ACU_IDS=['DCSC-00013','PADKND','DCSC-00005','DCSC-00030','DC11','DC02','DC01'];   // montante → foz
const ACU_PROP={PADKND:['DCSC-00013',10,0.5],'DCSC-00005':['PADKND',4,0.7],'DCSC-00030':['DCSC-00005',4,0.6],DC11:['DCSC-00030',4,0.4],DC02:['DCSC-00030',6,0.3],DC01:['DCSC-00030',7,0.1]}; // [origem, atraso h, fator]
const TIDAL=new Set(['DC01','DC02','DC03','DC04','DC06','DC09','DC11','DCSC-00005','DCSC-00030']);
const MIRIM_EXTRA=['DC04','DC05','DC06'];
const RAIN_PTS=[
  {id:'CAB',nome:'Cabeceiras (alto Itajaí-Mirim)',lat:-27.45,lon:-49.47,cem:/VIDAL RAMOS|PRESIDENTE NEREU/},
  {id:'VR',nome:'Vidal Ramos',lat:-27.39,lon:-49.36,cem:/VIDAL RAMOS/},
  {id:'BT',nome:'Botuverá',lat:-27.20,lon:-49.08,cem:/BOTUVER/},
  {id:'GB',nome:'Guabiruba',lat:-27.09,lon:-48.98,cem:/GUABIRUBA/},
  {id:'BQ',nome:'Brusque',lat:-27.10,lon:-48.92,cem:/BRUSQUE/},
  {id:'IT',nome:'Itajaí / baixo curso',lat:-26.95,lon:-48.75,cem:/ITAJA/},
];
// Umidade do solo (Open-Meteo, mesma série do ERA5) no início da janela de chuva, 72 h antes de agora: mostra quanto
// choveu nas semanas anteriores, que a janela de 72 h não vê. Por ponto: [seco, úmido] = percentis 10 e 90 de 2016 a 2025.
// Solo seco reduz o CN até a condição seca do método SCS (AMC I); solo úmido aumenta até a condição úmida (AMC III).
// Teste dos 90 dias (calibrar-solo.mjs, dez/2026): centrada em 0, a correção piorou tudo (o período foi úmido e os CN já foram
// calibrados nele); centrada na umidade da calibração, ficou neutra (erro ±1 cm, picos uns melhores, outros piores).
// Por isso está DESLIGADA (SOLO_FORCA = 0): o site só mostra a umidade. Refazer o teste depois de um período seco.
let SOLO_CAMADA='soil_moisture_9_to_27cm';
let SOLO_CLIM={CAB:[0.388,0.494],VR:[0.411,0.499],BT:[0.399,0.499],GB:[0.403,0.497],BQ:[0.403,0.497],IT:[0.389,0.493]};
let SOLO_REF=0.87;    // umidade (índice 0–1) em que os CN foram calibrados (mediana de set–nov/2026): nela a correção é zero
let SOLO_FORCA=0;     // força da correção (0 = desligada; 1 = até AMC I/III); o campo "solo" de cada ponto substitui
const TIDE_PT={lat:-26.91,lon:-48.60};
const FRESH_MS=3*3600e3;

/* ============================ ESTADO ============================ */
const CH=structuredClone(DEFAULT_CHAIN);
let LIVE=null, rain=null, tide=null, model=null, TIDEFIT=null, ACU={}, TA=null;

/* ============================ UTIL ============================ */
const fmt=(v,d=2)=>v==null||isNaN(v)?'—':(+v).toFixed(d).replace('.',',');
const hh=d=>d.toLocaleString('pt-BR',{weekday:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const hm=d=>new Date(d).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});
const avg=a=>a.reduce((x,y)=>x+y,0)/a.length;
const sum=a=>a.reduce((x,y)=>x+(y||0),0);
const ST_LABEL={ok:'Normal',warn:'Atenção',alert:'Alerta',crit:'Emergência',na:'Sem dado'};
const ST_COLOR={ok:'#22c55e',warn:'#eab308',alert:'#f97316',crit:'#ef4444',na:'#64748b'};
function statusC(c,v){ if(v==null||isNaN(v)||!c||(c.att==null&&c.alr==null&&c.emg==null))return 'na'; if(c.emg!=null&&v>=c.emg)return 'crit'; if(c.alr!=null&&v>=c.alr)return 'alert'; if(c.att!=null&&v>=c.att)return 'warn'; return 'ok'; }
const byId=id=>CH.find(s=>s.id===id);
const sensor=id=>LIVE?.byId?.[id]||null;
const fresh=e=>e&&Date.now()-Date.parse(e.hora)<FRESH_MS;
function cotas(s){ const e=s.sensor&&sensor(s.sensor); const c=e?.cotas; return c&&c.atencao!=null?{att:c.atencao,alr:c.alerta,emg:c.emergencia,oficial:!e.cotasEstimadas}:{att:s.att,alr:s.alr,emg:s.emg,oficial:false}; }
const cotasSensor=e=>({att:e.cotas?.atencao,alr:e.cotas?.alerta,emg:e.cotas?.emergencia});
function idxOf(t){ return Math.round((t-rain.times[0].getTime())/3600e3); }
function obsHourly(serie){ const n=rain.times.length, s=new Array(n).fill(0), c=new Array(n).fill(0);
  for(const [t,v] of serie||[]){ const k=idxOf(Date.parse(t)); if(k>=0&&k<n&&v!=null){ s[k]+=v; c[k]++; } }
  return s.map((x,i)=>c[i]?x/c[i]:null); }

const gmt=t=>new Date(t.endsWith('Z')?t:t+'Z');
function setRain(times,byPt,minPt,maxPt,prob,info){
  const now=Date.now(); let i0=0; times.forEach((t,i)=>{ if(t.getTime()<=now) i0=i; });
  const modelPt={}; for(const k in byPt) modelPt[k]=byPt[k].slice();
  rain={times,byPt,minPt,maxPt,modelPt,prob,i0,obsN:{},...info};
}
const cpArr=o=>Object.fromEntries(Object.entries(o).map(([k,v])=>[k,v.slice()]));
// dados ao vivo publicados pelo coletor (dados/atual.json)
function setLive(j){ LIVE=j?{...j, byId:Object.fromEntries((j.estacoes||[]).map(e=>[e.id,e]))}:null; }
// previsão salva pelo coletor: média de ECMWF + GFS + ICON (Open-Meteo) ou MET Norway (reserva)
function rainFromPrevisao(P){
  const t0=Date.parse(P.t0), times=[...Array(P.n)].map((_,k)=>new Date(t0+k*3600e3)), b={},lo={},hi={},pr={};
  for(const p of RAIN_PTS){ const q=P.pontos[p.id]; if(!q) throw new Error('previsão sem o ponto '+p.id);
    b[p.id]=q.media.map(v=>v||0); lo[p.id]=q.min.map(v=>v||0); hi[p.id]=q.max.map(v=>v||0); pr[p.id]=q.prob||[]; }
  // umidade no início da janela: o coletor guarda as três camadas ({camada: valor}); o teste dos 90 dias passa só o número
  const solo=Object.fromEntries(RAIN_PTS.map(p=>{ const v=P.pontos[p.id].solo; return [p.id,typeof v==='number'?v:v?.[SOLO_CAMADA]??null]; }));
  setRain(times,b,lo,hi,pr,{fonte:P.fonte,modelos:P.modelos,gerado:P.gerado,solo});
}
// resposta direta do Open-Meteo (um modelo só), usada quando o coletor está sem previsão
function rainFromOpenMeteo(j){ if(!Array.isArray(j)) j=[j];
  const times=j[0].hourly.time.map(gmt), b={},pr={};
  RAIN_PTS.forEach((p,i)=>{ b[p.id]=j[i].hourly.precipitation.map(v=>v||0); pr[p.id]=j[i].hourly.precipitation_probability; });
  setRain(times,b,cpArr(b),cpArr(b),pr,{fonte:'Open-Meteo (consulta direta)',modelos:['melhor modelo disponível'],gerado:new Date().toISOString()});
}
// maré do Open-Meteo Marine
function tideFromMarine(j){ tide={times:j.hourly.time.map(gmt),h:j.hourly.sea_level_height_msl}; }
const OM_RAIN_URL=()=>`https://api.open-meteo.com/v1/forecast?latitude=${RAIN_PTS.map(p=>p.lat).join(',')}&longitude=${RAIN_PTS.map(p=>p.lon).join(',')}&hourly=precipitation,precipitation_probability&past_days=3&forecast_days=4&timezone=GMT`;
const OM_TIDE_URL=()=>`https://marine-api.open-meteo.com/v1/marine?latitude=${TIDE_PT.lat}&longitude=${TIDE_PT.lon}&hourly=sea_level_height_msl&past_days=3&forecast_days=4&timezone=GMT`;

/* ---- chuva medida (CEMADEN) substitui o modelo nas últimas 72 h ---- */
function gaugeHourly(g){
  if(g.h72==null||!g.hora||Date.now()-Date.parse(g.hora)>FRESH_MS) return null;
  const B=[[1,g.h1],[3,g.h3],[6,g.h6],[12,g.h12],[24,g.h24],[48,g.h48],[72,g.h72]];
  const out=new Array(72).fill(0); let pH=0,pV=0;
  for(const [h,v] of B){ if(v==null) continue; const val=Math.max(pV,v), rate=(val-pV)/(h-pH); for(let k=pH;k<h;k++) out[71-k]=rate; pH=h; pV=val; }
  return out;
}
function applyObsRain(){
  if(!LIVE?.chuva) return;
  for(const p of RAIN_PTS){
    const gs=LIVE.chuva.filter(g=>p.cem.test(g.cidade)).map(gaugeHourly).filter(Boolean);
    rain.obsN[p.id]=gs.length; if(!gs.length) continue;
    for(let k=0;k<72;k++){ const i=rain.i0-71+k; if(i>=0){ const v=avg(gs.map(g=>g[k])); rain.byPt[p.id][i]=rain.minPt[p.id][i]=rain.maxPt[p.id][i]=v; } }
  }
}

/* ---- maré alinhada ao eixo horário ---- */
function tideAligned(){ const n=rain.times.length, a=new Array(n).fill(null); if(!tide) return a;
  tide.times.forEach((t,j)=>{ const k=idxOf(t.getTime()); if(k>=0&&k<n) a[k]=tide.h[j]; }); return a; }
function fitTide(id){
  const e=sensor(id); if(!e||!tide) return null; const oh=obsHourly(e.serie); let best=null;
  for(let L=0;L<=4;L++){ const xs=[],ys=[];
    for(let i=0;i<=rain.i0;i++){ if(oh[i]==null||i-L<0||TA[i-L]==null) continue; xs.push(TA[i-L]); ys.push(oh[i]); }
    if(xs.length<12) continue; const mx=avg(xs),my=avg(ys); let sxy=0,sxx=0,syy=0;
    xs.forEach((x,i)=>{ sxy+=(x-mx)*(ys[i]-my); sxx+=(x-mx)**2; syy+=(ys[i]-my)**2; });
    if(!sxx||!syy) continue; const b=sxy/sxx, r2=sxy*sxy/(sxx*syy);
    if(!best||r2>best.r2) best={a:my-b*mx,b,lag:L,r2,n:xs.length}; }
  return best;
}

/* ---- Itajaí-Açu: medido + projeção (tendência amortecida / maré / propagação) ---- */
// Para cada sensor do Açu: "base" = nível sem a oscilação da maré.
//  - maré detectada pelos dados (regressão com a maré prevista, R² > 0,4): base = medido − β·maré
//  - oscila mas sem ajuste bom: base = média móvel de 13 h (um ciclo de maré)
// Futuro: só a estação mais a montante usa tendência própria (amortecida e limitada a ±1 m);
// as demais recebem a variação da estação de montante com atraso e atenuação (sem contar em dobro).
function buildAcu(){
  ACU={}; const n=rain.times.length, i0=rain.i0;
  for(const id of ACU_IDS){
    const e=sensor(id); if(!e) continue; const oh=obsHourly(e.serie);
    let last=i0; while(last>0&&oh[last]==null) last--; if(oh[last]==null) continue;
    const fit=TIDAL.has(id)?fitTide(id):null, tidal=fit&&fit.r2>0.4;  // só sensores do baixo curso (evita correlação espúria rio acima)
    const rec=oh.slice(Math.max(0,last-24),last+1).filter(v=>v!=null), amp=rec.length?Math.max(...rec)-Math.min(...rec):0;
    const base=new Array(n).fill(null);
    for(let i=0;i<=last;i++){
      if(tidal){ if(oh[i]!=null&&TA[i-fit.lag]!=null) base[i]=oh[i]-fit.b*TA[i-fit.lag]; }
      else if(TIDAL.has(id)&&amp>0.25){ const w=oh.slice(Math.max(0,i-12),i+1).filter(v=>v!=null); if(w.length) base[i]=avg(w); }
      else base[i]=oh[i];
    }
    for(let i=1;i<=last;i++) if(base[i]==null) base[i]=base[i-1];
    const b0=base[last]??oh[last], pr=ACU_PROP[id], src=pr&&ACU[pr[0]];
    for(let i=last+1;i<n;i++){
      if(src){ const [_,lag,f]=pr, a=src.base[i-lag], r=src.base[last-lag]; base[i]=b0+(a!=null&&r!=null?f*(a-r):0); }
      else{ const ref=base[last-3], slope=ref!=null?(b0-ref)/3:0, tau=6; base[i]=b0+Math.max(-1,Math.min(1,slope*tau*(1-Math.exp(-(i-last)/tau)))); }
    }
    const full=oh.slice(); for(let i=last+1;i<n;i++) full[i]=base[i]+(tidal?fit.b*(TA[i-fit.lag]??0):0);
    ACU[id]={e,full,mean:base,base,last,fit:tidal?fit:null};
  }
}
function acuBackwater(){ const n=rain.times.length, a=new Array(n).fill(0), d=ACU.DC02; if(!d) return a;
  const ref=d.mean[rain.i0]; for(let i=rain.i0+1;i<n;i++) a[i]=(d.mean[i]??ref)-ref; return a; }

/* ============================ MODELO ============================ */
function basinRain(s){ const n=rain.times.length,out=new Array(n).fill(0);
  s.rain.forEach(pid=>rain.byPt[pid].forEach((v,i)=>out[i]+=v/s.rain.length)); return out; }
// umidade do solo do ponto de chuva: 0 = seco (percentil 10), 1 = úmido (percentil 90); null sem dado
function soloIdx(pid){ const v=rain.solo?.[pid], c=SOLO_CLIM[pid]; if(v==null||!c||c[1]<=c[0]) return null; return Math.max(0,Math.min(1,(v-c[0])/(c[1]-c[0]))); }
function soloPonto(s){ const w=s.rain.map(soloIdx).filter(x=>x!=null); return w.length?avg(w):null; }
// CN corrigido pela umidade: em SOLO_REF fica o CN calibrado; nas pontas vai até AMC I (seco) ou AMC III (úmido), vezes a força
function cnEfetivo(s){ const w=soloPonto(s), forca=s.solo??SOLO_FORCA; if(w==null||!forca) return s.cn; const r=SOLO_REF, f=w>=r?(w-r)/(1-r||1):(w-r)/(r||1), cn=s.cn;
  const alvo=f>0?23*cn/(10+0.13*cn):4.2*cn/(10-0.058*cn); return Math.max(30,Math.min(98,cn+forca*Math.abs(f)*(alvo-cn))); }
function triUH(tp){ const tb=Math.max(2,Math.round(2.67*tp)),u=[]; for(let t=0;t<=tb;t++) u.push(t<=tp?t/tp:Math.max(0,(tb-t)/(tb-tp))); const s=sum(u); return u.map(x=>x/s); }
function obsNow(s){
  if(s.sensor){ const e=sensor(s.sensor); return fresh(e)?{nivel:e.nivel,hora:e.hora,src:'sensor'}:null; }
  return null;
}
// tempo de deslocamento: usa o medido nas cheias registradas (2+ cheias = mediana; 1 cheia = média com o valor de referência)
function lagBase(s){ const p=LIVE?.propagacao?.[s.id];
  if(p&&p.n>=2) return {h:p.mediana,src:'medido',n:p.n,p};
  if(p&&p.n===1) return {h:Math.round((s.lag+p.mediana)/2),src:'parcial',n:1,p};
  return {h:s.lag,src:'referência',n:0,p}; }
// Trechos sem 2 cheias medidas usam o acervo de cheias passadas: o tempo total medido num trecho longo
// (Brusque → canal ou Vidal Ramos → canal), menos os trechos já medidos, é repartido na proporção dos valores de referência.
const LAG_LONGOS=['BQ>IC','VR>IC'];   // do mais curto ao mais longo
function lagInfo(s){ const b=lagBase(s); if(b.src==='medido') return b;
  for(const k of LAG_LONGOS){ const c=LIVE?.propagacao?.[k]; if(!c||c.n<2||c.mediana==null||!c.trechos?.includes(s.id)) continue;
    const hops=c.trechos.map(byId).filter(Boolean), base=hops.map(lagBase);
    const fixo=sum(base.filter(x=>x.src==='medido').map(x=>x.h)), ref=sum(hops.filter((x,i)=>base[i].src!=='medido').map(x=>x.lag));
    if(!ref||c.mediana<=fixo) continue;
    const f=Math.min(2.5,Math.max(0.4,(c.mediana-fixo)/ref));
    return {h:Math.max(1,Math.round(s.lag*f)),src:'acervo',n:c.n,p:b.p,longo:c}; }
  return b; }
function runModel(){
  const n=rain.times.length,i0=rain.i0; model={}; const Q={};
  for(const s of CH) s._lag=s.up?lagInfo(s).h:0;
  TA=tideAligned(); TIDEFIT=fitTide('DC03'); buildAcu(); const bw=acuBackwater();
  for(const s of CH){
    s._cn=cnEfetivo(s); s._solo=soloPonto(s);
    const P=basinRain(s),S=25400/s._cn-254,Ia=0.2*S; let cum=0,prev=0; const inc=[];
    for(let i=0;i<n;i++){ cum+=P[i]; const q=cum>Ia?((cum-Ia)**2)/(cum+0.8*S):0; inc.push(q-prev); prev=q; }
    const uh=triUH(s.tp), q=new Array(n).fill(0);
    for(let i=0;i<n;i++){ if(!inc[i])continue; for(let j=0;j<uh.length&&i+j<n;j++) q[i+j]+=inc[i]*uh[j]; }
    if(s.up&&Q[s.up]){ const u=Q[s.up]; for(let i=0;i<n;i++) q[i]+=s.alpha*u[Math.max(0,i-s._lag)]; }
    Q[s.id]=q;
    let lvl=q.map(v=>s.base+s.k*Math.pow(Math.max(0,v),0.6));
    if(s.tide!=null){ const tf=(s.tideAuto&&TIDEFIT&&TIDEFIT.r2>0.4)?TIDEFIT:{b:s.tide,lag:s.tideLag}; s._tf=tf;
      lvl=lvl.map((v,i)=>v+tf.b*(TA[Math.max(0,i-tf.lag)]??0)); }
    if(s.acu) lvl=lvl.map((v,i)=>v+s.acu*bw[i]);
    const o=obsNow(s); if(o){ const off=o.nivel-lvl[i0]; lvl=lvl.map(v=>v+off); }
    model[s.id]=lvl;
  }
  model._bw=bw;
}
function stats(s){
  const L=model[s.id],i0=rain.i0,n=L.length,c=cotas(s); let pk=i0; for(let i=i0;i<n;i++) if(L[i]>L[pk]) pk=i;
  const first=th=>{ if(th==null) return null; if(L[i0]>=th) return 0; for(let i=i0;i<n;i++) if(L[i]>=th) return i-i0; return null; };
  let max24=-1e9; for(let i=i0;i<=Math.min(n-1,i0+24);i++) max24=Math.max(max24,L[i]);
  return {now:L[i0],peak:L[pk],peakH:pk-i0,peakT:rain.times[pk],tAtt:first(c.att),tAlr:first(c.alr),tEmg:first(c.emg),max24,rate6:(L[Math.min(n-1,i0+6)]-L[i0])/6,c};
}
