import pickle,numpy as np
from PIL import Image
f=pickle.load(open('fire.pkl','rb')); N=len(f); W,H=300,230
def pm(im,sz,flip):
    a=np.asarray((im.transpose(0) if flip else im).resize(sz,Image.LANCZOS)).astype(float)/255; a=a.copy(); a[...,:3]*=a[...,3:]; return a
def put(c,a,x,y):
    x0,y0=max(x,0),max(y,0); x1,y1=min(x+a.shape[1],W),min(y+a.shape[0],H)
    s=a[y0-y:y1-y,x0-x:x1-x]; d=c[y0:y1,x0:x1]; d[...]=np.maximum(d,s*.93+d*(1-s[...,3:])*1)
fr=[]
for i in range(N):
    c=np.zeros((H,W,4))
    for dx,sc,off,fl in((-62,.50,9,1),(64,.47,17,0),(-30,.62,5,0),(34,.66,13,1),(0,.80,0,0)):
        w,h=int(340*sc*1.12),int(440*sc*.72); put(c,pm(f[(i+off)%N],(w,h),fl),W//2+dx-w//2,H-h+4)
    a=np.clip(c[...,3:]*1.25,0,1); c[...,:3]=np.where(a>0,c[...,:3]/np.maximum(c[...,3:],1e-4),0); c[...,3:]=a; fr.append(Image.fromarray((c.clip(0,1)*255).astype('uint8'),'RGBA'))
C=6; sh=Image.new('RGBA',(W*C,H*(N//C)))
for i,x in enumerate(fr): sh.paste(x,(i%C*W,i//C*H))
sh.save('sheet.png'); sh.save('fire.webp',quality=62,method=6,alpha_quality=70); print(sh.size)
import os; print(os.path.getsize('fire.webp'))
p=Image.new('RGB',(W*3,H*2),(25,12,8))
for i in range(6): p.paste(fr[i*4],(i%3*W,i//3*H),fr[i*4])
p.save('p.png')
