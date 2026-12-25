import numpy as np
from scipy.ndimage import map_coordinates as mc, gaussian_filter as gf, zoom
from scipy.fft import dctn,idctn
from PIL import Image
rng=np.random.default_rng(3); H,W=220,170
yy,xx=np.mgrid[0:H,0:W].astype(np.float32); u=np.zeros((H,W),np.float32); v=u.copy(); T=u.copy()
ky=np.arange(H)[:,None]*np.pi/H; kx=np.arange(W)[None]*np.pi/W; lam=(2*np.cos(ky)-2)+(2*np.cos(kx)-2); lam[0,0]=1
def adv(f,o=1): return mc(f,[yy-v,xx-u],order=o,mode='nearest')
N=24; warm=90; X=8; sub=3; fr=[]; ph=rng.random(7)*6.28
for t in range((warm+N+X)*sub):
    s=t/sub; src=np.zeros((H,W),np.float32)
    for i in range(7):
        c=W/2+(i-3)*15+4*np.sin(s*.31+ph[i]); p=.72+.42*np.sin(s*(.33+.07*i)+ph[i]*3)
        src=np.maximum(src,p*np.exp(-((xx-c)/12)**2-((yy-(H-16))/9)**2)*(1.15-.13*abs(i-3)))
    T=np.maximum(T,src); v-=.17*T; 
    w=np.gradient(v,axis=1)-np.gradient(u,axis=0); g=np.abs(w); gy,gx=np.gradient(g); m=np.hypot(gx,gy)+1e-5
    u+=.34*gy/m*w; v-=.34*gx/m*w
    u,v=adv(u),adv(v); div=np.gradient(u,axis=1)+np.gradient(v,axis=0); p=dctn(div,norm='ortho')/lam; p[0,0]=0; p=idctn(p,norm='ortho'); u-=np.gradient(p,axis=1); v-=np.gradient(p,axis=0)
    u*=.992; v*=.992; T=np.clip(adv(T)*.985-.0062-.00006*np.abs(xx-W/2),0,1.6)
    if t%sub==sub-1 and s>=warm-.7: fr.append(T.copy())
fr=fr[-(N+X):]
for k in range(X): a=(k+1)/(X+1); fr[k]=fr[k]*a+fr[N+k]*(1-a)
fr=fr[:N]; stops=[0,.10,.22,.40,.62,.85,1.1]; col=np.array([(120,10,0),(190,28,0),(240,74,4),(255,132,14),(255,196,48),(255,236,130),(255,252,220)],float); al=np.array([0,.25,.8,.95,1,1,1])
out=[]
for f in fr:
    f=zoom(gf(f,.6),2,order=3); f=np.clip(f,0,1.2)
    rgb=np.stack([np.interp(f,stops,col[:,c]) for c in range(3)]+[np.interp(f,stops,al)*255],-1); hh=f.shape[0]
    fade=np.clip((hh-10-np.arange(hh))/14,0,1)[:,None]; rgb[...,3]*=fade
    e=np.clip(np.minimum(np.arange(W*2),W*2-1-np.arange(W*2))/20,0,1); rgb[...,3]*=e
    out.append(Image.fromarray(rgb.clip(0,255).astype('uint8'),'RGBA'))
import pickle; pickle.dump(out,open('fire.pkl','wb'))
S=Image.new('RGB',(340*6,440),(20,12,10))
for i in range(6): S.paste(out[i*4],(i*340,0),out[i*4])
S.resize((1080,233)).save('firep.png')
