import React, {useLayoutEffect, useRef} from 'react';
import {AbsoluteFill, Html5Audio, staticFile, useCurrentFrame} from 'remotion';
import './karaoke-frame.js';
import cues from './palette-cues.json';
import {markAccent, scoreMotion} from './score-motion.js';
import './launch.css';

const W = 1080;
const H = 1920;
const FPS = 60;
const TYPE_START = .53;
const TYPE_FRAME = Math.round(TYPE_START * FPS);
const PLAY_START = 4.42;
const STYLE = 10.16;
const TOGGLE = Math.round(11.90 * FPS) / FPS;
const FORMATS = 16.36;
const PORTRAIT = 18.31;
const EXPORT = 22.22;
const PIANO = 24.16;
const MATCH = Math.round(27.32 * FPS) / FPS;

const lyrics = [
  ["And now the end is near", 4.99, 7.08],
  ["So I face the final curtain", 7.44, 9.53],
  ["My friend, I'll say it clear", 9.91, 12.54],
  ["I'll state my case of which I'm certain", 12.89, 15.48],
  ["I've lived a life that's full", 15.86, 17.95],
  ["I've traveled each and every highway", 18.31, 21.13],
  ["And more, much more than this", 21.49, 23.88],
  ["I did it my way", 24.42, 27.12],
];
const typingText = lyrics.map(([line]) => line).join('\n');
const TYPE_END = (TYPE_FRAME + typingText.length) / FPS;
const PLAYER = TYPE_END + .19;
const playbackLyrics = lyrics.map(([text, time, end], i) => ({id:String(i),text,time:time-PLAY_START,end:end-PLAY_START}));

const initial = ['#251f38','#fff0dd','#ffb547'];
const channels = [
  [initial[0],'#202c46','#293747','#30314b','#263a35','#3e2a3c'],
  [initial[1],'#e5efff','#ffe2ec','#e6f7eb','#ffe9ac'],
  [initial[2],'#92dbff','#ffc18f','#8cf1c0','#d4b8ff','#f5aace'],
];
const labels = ['Фон','Текст','Активная строка'];
const limit = (p) => Math.max(0,Math.min(1,p));
const smooth = p => {const x=limit(p);return x*x*(3-2*x);};
const between = (t,a,b) => smooth((t-a)/(b-a));
const lerp = (a,b,p) => a+(b-a)*p;

function mixColor(a,b,p) {
  const rgb = hex => hex.slice(1).match(/../g).map(n=>parseInt(n,16));
  const A=rgb(a), B=rgb(b);
  return 'rgb('+A.map((v,i)=>Math.round(lerp(v,B[i],p))).join(',')+')';
}

// A deterministic choice keeps the same hits in Studio and in the render.
let seed=9203, previous=-1;
const changes = cues.map(({at,strength})=>{
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  let target=seed%3;
  if(target===previous)target=(target+1+(seed>>>8)%2)%3;
  previous=target;
  const colors=channels[target];
  return {at:Math.round(at*FPS),target,strength,color:colors[1+(seed>>>12)%(colors.length-1)]};
});
function palette(frame) {
  const colors=initial.slice();
  let last;
  for (const cue of changes) {
    if(frame<cue.at)break;
    const options=channels[cue.target];
    colors[cue.target]=colors[cue.target]===cue.color
      ? options[(options.indexOf(cue.color)+1)%options.length] : cue.color;
    last=cue;
  }
  return {colors,last};
}

function ExportPreview({t, colors=initial, wide=false, fill=true, turn}){
  const canvas=useRef(null);
  const format=wide?'landscape-tv':'reel';
  const {width,height}=window.karaokeFrameSize(format);
  const [backgroundColor,textColor,activeColor]=colors;
  useLayoutEffect(()=>{
    const track={
      title:'My Way',artist:'Frank Sinatra',authorName:'',duration:MATCH-PLAY_START,
      lyrics:playbackLyrics,
      style:{font:'Arial',textY:45,fillAnimation:fill,backgroundColor,textColor,activeColor},
    };
    const ctx=canvas.current.getContext('2d');
    const time=Math.max(0,t-PLAY_START);
    if(turn===undefined){
      window.drawKaraokeFrame(ctx,track,format,time,track.duration,{cover:null,author:''});
    }else{
      ctx.clearRect(0,0,1280,1280);
      window.drawFormatTurn(ctx,track,time,track.duration,turn);
    }
  },[t,format,fill,backgroundColor,textColor,activeColor,turn]);
  return <canvas className="kc-output" ref={canvas} width={turn===undefined?width:1280} height={turn===undefined?height:1280}/>;
}

function TextPanel({t,strings}){
  const typed=typingText.slice(0,Math.max(0,Math.round(t*FPS)-TYPE_FRAME));
  const allTyped=typed.length===typingText.length;
  const position=between(t,TYPE_START,.69);
  const drift=between(t,TYPE_START,TYPE_END);
  const leaving=between(t,TYPE_END,PLAYER+.34);
  return <div className="kc-stationary" style={{opacity:position,transformOrigin:'12% 50%',
    transform:`translateY(${(1-position)*48-30*drift-110*leaving-6*strings}px) scale(${1+.043*drift+.045*leaving+.018*strings})`}}>
    <div className="kc-label">Текст песни</div>
    <div className="kc-textArea" style={{borderColor:mixColor('#766582','#efb775',strings*.82)}}>
      <div className="kc-typed">{typed}{!allTyped&&<i className="kc-caret"/>}</div>
    </div>
    <div className="kc-fileAction">Загрузить .lrc</div>
  </div>;
}

function PlayerScene({t,motion}){
  const on=t>=TOGGLE;
  const entering=between(t,TYPE_END,4.96);
  const controls=between(t,STYLE-.22,STYLE);
  const switchOn=between(t,TOGGLE-.14,TOGGLE);
  const press=Math.exp(-Math.abs(t-TOGGLE)*12);
  // Rack in for the first drum entrance, open out on the switch, then tighten
  // again as the half-beats arrive in the last two seconds of this shot.
  const phrase= .043*between(t,4.96,7.44) + .07*between(t,9.91,STYLE)
    - .093*between(t,11.67,TOGGLE) + .081*between(t,13.88,14.38)
    - .078*between(t,15.63,15.99);
  const cameraScale=1+phrase+.055*(1-entering)+.026*motion.strings+.065*motion.drum;
  const boundary=lerp(108,-8,entering);
  return <AbsoluteFill style={{clipPath:`polygon(0 ${boundary}%,100% ${boundary-8}%,100% 100%,0 100%)`}}>
    <AbsoluteFill style={{transformOrigin:'20% 55%',transform:`scale(${cameraScale})`}}>
      <ExportPreview t={t} fill={on}/>
    </AbsoluteFill>
    {controls>0&&<div className="kc-styleControl" style={{opacity:controls,translate:`0 ${(1-controls)*100}px`,
      borderColor:mixColor('#71607d','#e5b37b',motion.drum*.85)}} >
      <span>Анимация заливки</span>
      <div className="kc-switch" style={{scale:1+.06*press,background:mixColor('#514258','#ffb547',switchOn)}}><i style={{left:7+40*switchOn,background:mixColor('#fff5e7','#281f31',switchOn)}}/></div>
    </div>}
  </AbsoluteFill>;
}

const WIDE_WIDTH=930;
const WIDE_HEIGHT=WIDE_WIDTH*9/16;
function FormatScene({t,motion}){
  // The turn crosses 45° on the second drum attack and locks at 19.17.
  const first=limit((t-PORTRAIT)/(18.80-PORTRAIT));
  const second=limit((t-18.80)/(19.17-18.80));
  // Cubic Hermite tangents keep angular speed continuous through the accent.
  const turn=.5*smooth(first)+1.7*(18.80-PORTRAIT)*first*first*(first-1)
    +.5*smooth(second)+1.7*(19.17-18.80)*second*(1-second)**2;
  const zoom=.28*between(t,21.49,21.73)+.72*between(t,21.73,EXPORT);
  const scale=lerp(1,W/WIDE_HEIGHT,zoom);
  const angle=-90*turn;
  const lift=Math.sin(Math.PI*turn);
  const selector=between(t,PORTRAIT-.17,PORTRAIT);
  const open=1-zoom;
  const framing=(.045*motion.drum+.05*motion.bass)*open;
  const radians=turn*Math.PI/2;
  const footprint=WIDE_WIDTH*Math.cos(radians)+WIDE_HEIGHT*Math.sin(radians);
  const frameScale=Math.min(1-.035*lift+framing,(W-12)/footprint)*scale;
  return <>
    <div className="kc-ratioHeader" style={{opacity:Math.max(0,1-zoom*1.75)}}>
      <div className="kc-label">Формат ролика</div>
      <div className="kc-ratios" aria-label="Формат ролика">
        <i style={{transform:`translateX(${selector*188}px)`}}/>
        <span style={{color:mixColor('#26192c','#c9bdd0',selector)}}>16:9</span>
        <span style={{color:mixColor('#c9bdd0','#26192c',selector)}}>9:16</span>
      </div>
    </div>
    <div className="kc-formatScreen" style={{
      left:W/2,top:lerp(919,H/2,zoom)-lift*24-21*motion.bass*open,width:WIDE_WIDTH,height:WIDE_HEIGHT,
      borderRadius:22*(1-zoom),borderWidth:0,backgroundColor:initial[0],
      transform:`translate(-50%,-50%) rotate(${angle}deg) scale(${frameScale})`,
    }}>
      <div style={{position:'absolute',left:'50%',top:'50%',
        width:turn===1?WIDE_HEIGHT:WIDE_WIDTH,height:turn===0?WIDE_HEIGHT:WIDE_WIDTH,
        transform:`translate(-50%,-50%) rotate(${-angle}deg)`}}>
        <ExportPreview t={t} wide={turn===0} turn={turn>0&&turn<1?turn:undefined}/>
      </div>
      <div style={{position:'absolute',inset:0,borderRadius:'inherit',boxShadow:`inset 0 0 0 ${3*(1-zoom)}px #c1afcb81`}}/>
    </div>
  </>;
}

const dockRects = [
  {x:120,y:1616,w:235,h:57,r:12},
  {x:423,y:1616,w:235,h:57,r:12},
  {x:726,y:1616,w:235,h:57,r:12},
];
const markRects = [
  {x:414,y:856,w:56,h:154,r:28},
  {x:512,y:758,w:56,h:252,r:28},
  {x:610,y:814,w:56,h:196,r:28},
];

function PaletteAndMark({t,frame,colors,last}){
  const final=t>=MATCH;
  const labelsAlpha=1-between(t,MATCH,27.62);
  const gold=between(t,27.93,28.9);
  const arrive=between(t,23.81,PIANO);
  return <AbsoluteFill style={{translate:`0 ${(1-arrive)*165}px`,opacity:arrive}}>
    {labelsAlpha>0&&<div className="kc-paletteBase" style={{opacity:labelsAlpha}}/>}
    <svg width={W} height={H} style={{position:'absolute',inset:0}}>
      {dockRects.map((r,i)=>{
        const end=markRects[i];
        const p=final?between(t,MATCH+i*.055,28.49+i*.075):0;
        const hit=last?.target===i?Math.exp(-(frame-last.at)/4)*Math.min(1,last.strength/2.4):0;
        const tuning=final?markAccent(frame,i)*(27+12*i)*between(t,MATCH,28.22):0;
        return <g key={i} style={{transform:`translateY(${-17*hit*(1-p)}px)`}}>
          {labelsAlpha>0&&<text x={r.x} y={r.y-20} fill="#f7f0ed" opacity={labelsAlpha} fontSize="29" fontWeight="650">{labels[i]}</text>}
          <rect x={lerp(r.x,end.x,p)+(i-1)*42*Math.sin(Math.PI*p)} y={lerp(r.y,end.y,p)-tuning}
            width={lerp(r.w,end.w,p)} height={lerp(r.h,end.h,p)+tuning}
            rx={lerp(r.r,end.r,p)} fill={mixColor(colors[i],'#ffb547',gold)}
            stroke={`rgba(255,237,216,${(.22+.68*hit)*(1-p)})`} strokeWidth={2+3*hit}/>
        </g>;
      })}
    </svg>
  </AbsoluteFill>;
}

export function Launch(){
  const frame=useCurrentFrame();
  const t=frame/FPS;
  const {colors,last}=palette(frame);
  const motion=scoreMotion(frame);
  const final=t>=MATCH;
  const bodyOpacity=1-between(t,MATCH,28.17);
  const formatIn=between(t,15.99,FORMATS);
  const afterExport=between(t,EXPORT,EXPORT+.16);
  const fullScale=1+afterExport*(1-between(t,27.09,MATCH))*(.041*motion.drum+.046*motion.bass);
  return <AbsoluteFill className="kc-stage">
    <Html5Audio src={staticFile('launch/score.wav')}/>
    {t>=TYPE_START&&t<4.96&&<TextPanel t={t} strings={motion.strings}/>}
    {t>=TYPE_END&&formatIn<1&&<AbsoluteFill style={{transform:`translateY(${-H*formatIn}px)`}}><PlayerScene t={t} motion={motion}/></AbsoluteFill>}
    {formatIn>0&&t<EXPORT&&<AbsoluteFill style={{transform:`translateY(${H*(1-formatIn)}px)`}}><FormatScene t={t} motion={motion}/></AbsoluteFill>}
    {t>=EXPORT&&<>
      {bodyOpacity>0&&<AbsoluteFill style={{opacity:bodyOpacity,transformOrigin:'9% 60%',transform:`scale(${fullScale})`}}>
        <ExportPreview t={Math.min(t,MATCH)} colors={colors}/>
      </AbsoluteFill>}
      {t>=PIANO-.30&&<PaletteAndMark t={t} frame={frame} colors={colors} last={last}/>}
      {final&&<div className="kc-url" style={{opacity:between(t,28.42,28.96),translate:`0 ${24*(1-between(t,28.42,28.96))}px`}}>karaokecraft.vercel.app/create</div>}
    </>}
  </AbsoluteFill>;
}



