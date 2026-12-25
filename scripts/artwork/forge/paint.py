# painterly pass: Kuwahara smoothing, local contrast, richer colour
import numpy as np, sys, os
from PIL import Image, ImageFilter
from scipy.ndimage import uniform_filter as uf, gaussian_filter as gf
os.makedirs('out',exist_ok=True)
def kuwa(a,r):
    L=a@[.3,.59,.11]; best=None
    for dy in(-1,1):
        for dx in(-1,1):
            o=(dy*(r//2+1),dx*(r//2+1)); sh=lambda q:np.roll(q,o,(0,1))
            m=uf(L,r); v=sh(uf(L*L,r)-m*m); c=np.stack([sh(uf(a[...,k],r)) for k in range(3)],-1)
            if best is None: best,bc=v,c
            else: w=v<best; best=np.where(w,v,best); bc=np.where(w[...,None],c,bc)
    return bc
def go(n,sat=1.1,con=1.06,gain=1.0):
    im=Image.open(n+'.png').convert('RGBA'); a=np.asarray(im).astype(float)/255; al=a[...,3:]; c=a[...,:3]*al
    k=.45*kuwa(c,3)+.55*c; k=k+.45*(k-gf(k,(1.6,1.6,0)))+.18*(k-gf(k,(14,14,0)))
    g=(k@[.3,.59,.11])[...,None]; k=(g+(k-g)*sat)*gain; hot=np.clip((k[...,:1]-k[...,2:]-.3)*2,0,1); k=k*(1-hot*np.array([0,.17,-.25])); k=np.where(al>0,k/np.maximum(al,1e-3),0); k=.5+(k-.5)*con+.01
    return Image.fromarray((np.concatenate([k.clip(0,1),al],-1)*255).round().astype('uint8'),'RGBA')
for n,o in(('bright','smithy-lit'),('dim','smithy-dim')):
    if os.path.exists(n+'.png'): go(n,gain=1.08).convert('RGB').save(f'out/{o}.webp',quality=80,method=6)
for n in('anvil','hammer'): go(n,1.15,1.05,1.12).save(f'out/{n}.webp',quality=82,method=6)
os.system('cp fire.webp out/; ls -la out')
