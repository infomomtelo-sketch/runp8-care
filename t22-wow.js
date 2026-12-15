/* Title22 "AI network" animation. One canvas: drifting nodes, links, pulses that
   travel between them, and (scan mode) a ring that checks the home in turn.
   Decoration only: reads and sends nothing. Respects reduced motion. */
(function(){
  var STEPS=['Checking staff records','Checking training hours','Checking certificates','Checking documents','Ready'];
  function mount(box,opt){
    opt=opt||{};var scan=!!opt.scan,cv=document.createElement('canvas'),cx=cv.getContext('2d');
    cv.style.cssText='position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none';
    if(getComputedStyle(box).position==='static')box.style.position='relative';
    box.insertBefore(cv,box.firstChild);
    var W,H,D,N,nodes=[],pulses=[],t0=null,reduce=window.matchMedia&&matchMedia('(prefers-reduced-motion:reduce)').matches;
    var seed=7;function rnd(){seed=(seed*16807)%2147483647;return (seed-1)/2147483646;}
    function size(){D=Math.min(window.devicePixelRatio||1,2);W=box.clientWidth;H=box.clientHeight;cv.width=W*D;cv.height=H*D;cx.setTransform(D,0,0,D,0,0);
      N=Math.max(18,Math.min(46,Math.round(W*H/16000)));nodes=[];for(var i=0;i<N;i++)nodes.push({x:rnd()*W,y:rnd()*H,vx:(rnd()-.5)*.18,vy:(rnd()-.5)*.18,r:1.2+rnd()*1.8});}
    size();var ro=window.ResizeObserver?new ResizeObserver(size):null;if(ro)ro.observe(box);
    var LINK=Math.min(150,Math.max(90,W/4));
    function frame(ts){
      if(!cv.isConnected){if(ro)ro.disconnect();return;}
      if(t0===null)t0=ts;var t=(ts-t0)/1000;
      cx.clearRect(0,0,W,H);
      for(var i=0;i<N;i++){var a=nodes[i];a.x+=a.vx;a.y+=a.vy;if(a.x<0||a.x>W)a.vx*=-1;if(a.y<0||a.y>H)a.vy*=-1;}
      cx.lineWidth=1;
      for(i=0;i<N;i++)for(var j=i+1;j<N;j++){var a=nodes[i],b=nodes[j],dx=a.x-b.x,dy=a.y-b.y,d=Math.sqrt(dx*dx+dy*dy);
        if(d<LINK){cx.strokeStyle='rgba(120,230,190,'+(0.22*(1-d/LINK))+')';cx.beginPath();cx.moveTo(a.x,a.y);cx.lineTo(b.x,b.y);cx.stroke();
          if(!reduce&&rnd()<.0009&&pulses.length<14)pulses.push({a:a,b:b,p:0});}}
      for(i=pulses.length-1;i>=0;i--){var q=pulses[i];q.p+=.016;if(q.p>=1){pulses.splice(i,1);continue;}
        var x=q.a.x+(q.b.x-q.a.x)*q.p,y=q.a.y+(q.b.y-q.a.y)*q.p,g=cx.createRadialGradient(x,y,0,x,y,9);
        g.addColorStop(0,'rgba(255,214,140,.95)');g.addColorStop(1,'rgba(255,214,140,0)');cx.fillStyle=g;cx.beginPath();cx.arc(x,y,9,0,7);cx.fill();}
      for(i=0;i<N;i++){var n=nodes[i];cx.fillStyle='rgba(170,255,220,.75)';cx.beginPath();cx.arc(n.x,n.y,n.r,0,7);cx.fill();}
      if(scan)ring(t);
      if(!reduce)requestAnimationFrame(frame);
    }
    function ring(t){
      var R=Math.min(W,H)*.2,x=W/2,y=H*.5,cyc=(reduce?99:t)%9,k=Math.min(4,Math.floor(cyc/1.7)),prog=Math.min(1,cyc/6.8);
      var s=cyc*1.4;cx.save();cx.translate(x,y);
      for(var r=0;r<3;r++){cx.strokeStyle='rgba(120,230,190,'+(.35-r*.1)+')';cx.lineWidth=1.5;cx.beginPath();cx.arc(0,0,R+r*R*.22,0,7);cx.stroke();}
      cx.rotate(s);var g=cx.createConicGradient?cx.createConicGradient(0,0,0):null;
      if(g&&cyc<6.8){g.addColorStop(0,'rgba(255,214,140,0)');g.addColorStop(.12,'rgba(255,214,140,.55)');g.addColorStop(.13,'rgba(255,214,140,0)');cx.fillStyle=g;cx.beginPath();cx.arc(0,0,R+R*.44,0,7);cx.fill();}
      cx.restore();cx.save();cx.translate(x,y);cx.rotate(-Math.PI/2);cx.lineWidth=7;cx.lineCap='round';cx.strokeStyle='#e8a23d';
      cx.beginPath();cx.arc(0,0,R*.82,0,Math.PI*2*prog);cx.stroke();cx.restore();
      cx.fillStyle='#fff';cx.textAlign='center';cx.font='700 '+Math.round(R*.5)+'px system-ui,sans-serif';cx.fillText(Math.round(prog*100)+'%',x,y+R*.18);
      cx.font='600 '+Math.max(13,Math.round(R*.2))+'px system-ui,sans-serif';cx.fillStyle='rgba(255,236,200,.95)';cx.fillText(STEPS[k]+(k<4?'\u2026':''),x,y+R*1.9);
    }
    requestAnimationFrame(frame);
    return{stop:function(){cv.remove();}};
  }
  window.T22Wow={mount:mount};
})();
