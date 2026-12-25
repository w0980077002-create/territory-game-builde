# Smithy renders for public/assets/territory/forge (#447). Python 3.13, pip install bpy==5.2.6 numpy scipy pillow.
# python scene.py bright|dim|anvil|hammer <samples> <percent>; fire.py, fire_sheet.py (fire), then paint.py.
import bpy, bmesh, math, random, sys
from mathutils import Vector
mode=sys.argv[1]; samples=int(sys.argv[2]); scale=int(sys.argv[3])
random.seed(7)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
def mat(name,cols,rough=.8,metal=0,scale=4,bump=.4,detail=8,emit=None,wave=False):
    m=bpy.data.materials.new(name); 
    try: m.use_nodes=True
    except Exception: pass
    n=m.node_tree.nodes; l=m.node_tree.links; b=next(x for x in n if x.type=='BSDF_PRINCIPLED')
    tc=n.new('ShaderNodeTexCoord'); src=tc.outputs['Object']
    if wave:
        mp=n.new('ShaderNodeMapping'); mp.inputs['Scale'].default_value=wave; l.new(src,mp.inputs[0]); src=mp.outputs[0]
    no=n.new('ShaderNodeTexNoise'); no.inputs['Scale'].default_value=scale; no.inputs['Detail'].default_value=detail; l.new(src,no.inputs['Vector'])
    r=n.new('ShaderNodeValToRGB'); r.color_ramp.elements[0].position=.32; r.color_ramp.elements[1].position=.7
    r.color_ramp.elements[0].color=(*cols[0],1); r.color_ramp.elements[1].color=(*cols[1],1)
    l.new(no.outputs[0],r.inputs[0])
    oi=n.new('ShaderNodeObjectInfo'); hs=n.new('ShaderNodeHueSaturation'); mr=n.new('ShaderNodeMapRange')
    mr.inputs[3].default_value=.65; mr.inputs[4].default_value=1.35; l.new(oi.outputs['Random'],mr.inputs[0]); l.new(mr.outputs[0],hs.inputs['Value']); l.new(r.outputs[0],hs.inputs['Color'])
    l.new(hs.outputs[0],b.inputs['Base Color'])
    b.inputs['Roughness'].default_value=rough; b.inputs['Metallic'].default_value=metal
    bp=n.new('ShaderNodeBump'); bp.inputs['Strength'].default_value=bump; bp.inputs['Distance'].default_value=.03; l.new(no.outputs[0],bp.inputs['Height']); l.new(bp.outputs[0],b.inputs['Normal'])
    if emit:
        er=n.new('ShaderNodeValToRGB'); e=er.color_ramp.elements
        for p,c in emit[:-1]:
            x=e.new(p); x.color=(*c,1)
        e.remove(e[0]); e.remove(e[-1])
        l.new(no.outputs[0],er.inputs[0]); l.new(er.outputs[0],b.inputs['Emission Color']); b.inputs['Emission Strength'].default_value=emit[-1]
    return m
stone=mat('stone',((.07,.065,.08),(.27,.25,.28)),.85,0,3.2,.8)
stone2=mat('stone2',((.09,.08,.09),(.36,.31,.31)),.8,0,3.5,.8)
mortar=mat('mortar',((.03,.022,.02),(.07,.05,.045)),.95,0,9,.6)
soot=mat('soot',((.008,.005,.004),(.03,.013,.009)),.95,0,6,.8)
wood=mat('wood',((.055,.022,.01),(.24,.11,.045)),.6,0,5,.7,wave=(1,1,.12))
woodx=mat('woodx',((.055,.022,.01),(.24,.11,.045)),.6,0,5,.7,wave=(.12,1,1))
steel=mat('steel',((.17,.17,.19),(.42,.42,.46)),.33,1,7,.25)
iron=mat('iron',((.06,.055,.06),(.2,.18,.18)),.5,1,8,.5)
gold=mat('gold',((.5,.24,.05),(.95,.55,.15)),.3,1,6,.2)
coal=mat('coal',((.01,.008,.008),(.04,.02,.015)),.9,0,5,.9,emit=[(.33,(1,.42,.05)),(.42,(1,.10,.005)),(.49,(.10,.004,0)),(.55,(0,0,0)),5])
hot=mat('hot',((.5,.1,.02),(.9,.3,.05)),.5,0,4,.1,emit=[(.2,(1,.12,.01)),(.55,(1,.28,.03)),(.8,(1,.44,.07)),3.4])
def add(ob,m,bev=0,disp=0,seg=3,lvl=3):
    ob.data.materials.append(m)
    if bev:
        b=ob.modifiers.new('b','BEVEL'); b.width=bev; b.segments=seg; b.limit_method='ANGLE'
    if disp:
        s=ob.modifiers.new('s','SUBSURF'); s.subdivision_type='SIMPLE'; s.levels=s.render_levels=lvl
        t=bpy.data.textures.new('t','CLOUDS'); t.noise_scale=.22
        d=ob.modifiers.new('d','DISPLACE'); d.texture=t; d.strength=disp; d.texture_coords='GLOBAL'; d.mid_level=.5
    for p in ob.data.polygons: p.use_smooth=True
    return ob
def box(x,y,z,sx,sy,sz,m,bev=.03,disp=0,rot=(0,0,0),lvl=3):
    bpy.ops.mesh.primitive_cube_add(size=1,location=(x,y,z),rotation=rot); o=bpy.context.object; o.scale=(sx,sy,sz)
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True); return add(o,m,bev,disp,lvl=lvl)
def cyl(x,y,z,r,h,m,rot=(0,0,0),bev=0,disp=0,v=48,r2=None):
    bpy.ops.mesh.primitive_cone_add(vertices=v,radius1=r,radius2=r if r2 is None else r2,depth=h,location=(x,y,z),rotation=rot); return add(bpy.context.object,m,bev,disp)
HX,AZ,R=-.42,1.02,.60   # hearth centre, arch spring height, opening radius
def room():
    box(0,.35,1.5,9,.3,5,mortar,0)
    z=-.1
    while z<3.6:
        h=random.uniform(.27,.36); x=-4+random.random()*.4
        while x<4:
            w=random.uniform(.38,.72); box(x+w/2,.2+random.uniform(-.03,.03),z+h/2,w-.025,.2,h-.025,stone,.045,.05); x+=w
        z+=h
    # hearth body with an arched hole
    body=box(HX,-.2,1.3,2.3,.7,3.4,mortar,0)
    bpy.ops.mesh.primitive_cylinder_add(vertices=64,radius=R+.06,depth=3,location=(HX,-.6,AZ),rotation=(math.pi/2,0,0)); c=bpy.context.object
    bpy.ops.mesh.primitive_cube_add(size=1,location=(HX,-.6,AZ-.3)); c2=bpy.context.object; c2.scale=(2*(R+.06),3,.6)
    for k in (c,c2):
        k.hide_render=True; bo=body.modifiers.new('x','BOOLEAN'); bo.object=k; bo.operation='DIFFERENCE'
    # inner chamber
    box(HX,.18,1.2,1.6,.1,1.6,soot,0,.0)
    for i in range(6):
        for j in range(6):
            box(HX-.75+i*.3+(j%2)*.12,.1,.62+j*.19,.28,.12,.17,soot,.03,.03,lvl=2)
    # face blocks
    z=.0
    while z<3.0:
        h=random.uniform(.17,.22); x=HX-1.16+random.random()*.1
        while x<HX+1.1:
            w=min(random.uniform(.15,.36),HX+1.18-x)
            if w<.09: break
            cx,cz=x+w/2,z+h/2
            pts=[(cx+a*w/2,cz+b*h/2) for a in(-1,0,1) for b in(-1,0,1)]
            hit=any((math.hypot(px-HX,pz-AZ)<R+.235 and pz>=AZ-.05) or (abs(px-HX)<R+.22 and .55<pz<AZ) for px,pz in pts)
            if not hit: box(cx,-.58+random.uniform(-.03,.03),cz,w-.025,.16,h-.025,stone2,.045,.05)
            x+=w
        z+=h
    # voussoirs, jambs
    n=11
    for i in range(n):
        a=math.pi*(i+.5)/n; rr=R+.13; key=i==n//2
        box(HX+math.cos(a)*(rr+(.03 if key else 0)),-.63-(.04 if key else 0),AZ+math.sin(a)*(rr+(.03 if key else 0)),.29 if not key else .36,.34,.205 if not key else .22,stone2,.04,.045,rot=(0,-a,0))
    for s in(-1,1):
        for k in range(2): box(HX+s*(R+.13),-.63,.66+k*.22,.29,.34,.205,stone2,.04,.045)
    for i in range(4): box(HX-.87+i*.58,-.74,.47,.56,.62,.17,stone2,.045,.05)
    # iron strap over hood
    box(HX,-.7,2.02,2.36,.05,.13,iron,.015)
    for i in range(9): 
        bpy.ops.mesh.primitive_uv_sphere_add(radius=.032,location=(HX-1.08+i*.27,-.73,2.02)); add(bpy.context.object,gold)
    # coals
    for i in range(230):
        x=random.gauss(0,.27); 
        if abs(x)>.55: continue
        y=random.uniform(-.62,.0); hh=.20*math.exp(-(x/.3)**2)
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2,radius=random.uniform(.045,.085),location=(HX+x,y,.59+random.uniform(0,1)*hh),rotation=[random.random()*6 for _ in range(3)]); o=bpy.context.object
        for v in o.data.vertices: v.co*=random.uniform(.78,1.16)
        add(o,coal); 
        for p in o.data.polygons: p.use_smooth=False
    # floor
    for i in range(12):
        for j in range(5): box(-3.6+i*.62+(j%2)*.3,-.9-j*.5,-.08,.6,.48,.16,stone,.04,.04,lvl=2)
    # timber
    for x in(-2.02,1.62): box(x,-.35,1.5,.27,.3,4,wood,.035,.03)
    box(0,-.42,2.42,6,.34,.27,woodx,.035,.03)
    # tool rail, left of the hearth
    rx=-1.78+.0
    box(1.2,.02,1.95,.75,.05,.09,woodx,.015)
    for i,x in enumerate((.95,1.2,1.44)):
        cyl(x,-.04,1.6,.02,.62,wood); box(x,-.04,1.33,.19 if i!=1 else .14,.09,.1,iron,.015)
    for i,z in enumerate((1.72,1.32)):
        bpy.ops.mesh.primitive_torus_add(major_radius=.11,minor_radius=.024,location=(-1.76,.0,z),rotation=(math.pi/2,0,0)); add(bpy.context.object,iron)
def anvil(ax,ay,az,s=1,stump=True,blade=True):
    root=bpy.data.objects.new('a',None); sc.collection.objects.link(root); before=set(bpy.data.objects)
    prof=[(-.27,0),(.27,0),(.27,.07),(.16,.11),(.105,.19),(.115,.26),(.2,.31),(.31,.34),(.31,.47),(-.27,.47),(-.27,.345),(-.19,.31),(-.115,.26),(-.105,.19),(-.16,.11),(-.27,.07)]
    bm=bmesh.new(); vs=[bm.verts.new((x,-.11 if .1<z<.3 else -.145,z)) for x,z in prof]; vb=[bm.verts.new((x,.11 if .1<z<.3 else .145,z)) for x,z in prof]; n=len(prof)
    bm.faces.new(vs); bm.faces.new(vb[::-1])
    for i in range(n): bm.faces.new((vs[i],vb[i],vb[(i+1)%n],vs[(i+1)%n]))
    bmesh.ops.recalc_face_normals(bm,faces=bm.faces); me=bpy.data.meshes.new('an'); bm.to_mesh(me); o=bpy.data.objects.new('an',me); sc.collection.objects.link(o); add(o,steel,.022,0,4)
    # horn: tapered, slightly raised
    bm=bmesh.new(); rings=[]; N=24
    for k in range(14):
        t=k/13; rr=(1-t)**.62; ring=[]
        for i in range(N):
            a=2*math.pi*i/N; ring.append(bm.verts.new((-.26-t*.36,math.cos(a)*.125*rr,.455-.075*rr+.02*t+math.sin(a)*.075*rr)))
        rings.append(ring)
    for k in range(13):
        for i in range(N): bm.faces.new((rings[k][i],rings[k][(i+1)%N],rings[k+1][(i+1)%N],rings[k+1][i]))
    bmesh.ops.recalc_face_normals(bm,faces=bm.faces); me=bpy.data.meshes.new('h'); bm.to_mesh(me); o=bpy.data.objects.new('h',me); sc.collection.objects.link(o); add(o,steel)
    if stump:
        cyl(0,0,-.3,.36,.6,wood,bev=.03,disp=.05)
        for z in(-.1,-.46):
            cyl(0,0,z,.385,.07,iron,bev=.012)
            for i in range(10):
                a=i*math.pi/5; bpy.ops.mesh.primitive_uv_sphere_add(radius=.022,location=(math.cos(a)*.387,math.sin(a)*.387,z)); add(bpy.context.object,gold)
    if blade:
        bm=bmesh.new(); pr=[(-.62,0),(-.5,.05),(.38,.062),(.38,-.062),(-.5,-.05)]
        t=[bm.verts.new((x,y,.5)) for x,y in pr]; b=[bm.verts.new((x,y,.478)) for x,y in pr]; bm.faces.new(t); bm.faces.new(b[::-1])
        for i in range(5): bm.faces.new((t[i],b[i],b[(i+1)%5],t[(i+1)%5]))
        bmesh.ops.recalc_face_normals(bm,faces=bm.faces); me=bpy.data.meshes.new('bl'); bm.to_mesh(me); o=bpy.data.objects.new('bl',me); sc.collection.objects.link(o); o.rotation_euler=(0,0,.16); add(o,hot,.006)
        box(.47,.075,.49,.2,.035,.03,iron,.01,rot=(0,0,.16))
    for o in set(bpy.data.objects)-before: o.parent=root
    root.location=(ax,ay,az); root.scale=(s,)*3; return root
def hammer():
    cyl(0,0,-.02,.035,1.0,wood,rot=(0,math.pi/2,0),bev=.01)
    box(-.5,0,-.02,.22,.21,.56,steel,.035,.012); 
    for z in(-.23,.19): box(-.5,0,z,.25,.24,.07,gold,.015)
    box(-.5,0,-.02,.24,.23,.09,iron,.012)
    for x in(.2,.28,.36,.44): cyl(x,0,-.02,.042,.045,iron,rot=(0,math.pi/2,0),bev=.01)
def light(kind,loc,e,col,size=.3,target=None):
    d=bpy.data.lights.new('l',kind); d.energy=e; d.color=col
    if kind=='AREA': d.size=size
    else: d.shadow_soft_size=size
    o=bpy.data.objects.new('l',d); o.location=loc; sc.collection.objects.link(o)
    if target: o.rotation_euler=(Vector(target)-Vector(loc)).to_track_quat('-Z','Y').to_euler()
    return o
cam=bpy.data.cameras.new('c'); co=bpy.data.objects.new('c',cam); sc.collection.objects.link(co); sc.camera=co
def look(loc,tgt,lens): co.location=loc; co.rotation_euler=(Vector(tgt)-Vector(loc)).to_track_quat('-Z','Y').to_euler(); cam.lens=lens
w=bpy.data.worlds.new('w'); sc.world=w
try: w.use_nodes=True
except Exception: pass
bg=next(x for x in w.node_tree.nodes if x.type=='BACKGROUND'); bg.inputs[0].default_value=(.10,.13,.24,1); bg.inputs[1].default_value=.35
if mode in('dim','bright'):
    k=1 if mode=='bright' else .62
    room(); anvil(-1.17,-1.55,.52,.96)
    look((.05,-5.2,1.75),(.05,0,1.2),37)
    light('POINT',(HX,-.5,1.05),120*k,(1,.27,.045),.22)
    light('POINT',(HX,-1.05,1.0),85*k,(1,.33,.07),.35)
    light('AREA',(-2.6,-3.6,3.3),95,(.55,.68,1),1.4,(-.6,-.5,.9))
    light('AREA',(2.8,-3.4,2.6),55,(1,.62,.34),1.2,(.8,0,1.2))
    light('POINT',(-1.17,-1.75,1.2),6*k,(1,.33,.06),.1)
    W,H=1080,640
elif mode=='anvil':
    anvil(0,0,.6,1,True,False); look((.05,-3.2,1.7),(-.08,0,.72),78)
    light('AREA',(-1.6,-2,2.8),70,(1,.8,.6),1,(0,0,.9)); light('AREA',(1.8,-.4,1.6),90,(1,.45,.14),.8,(0,0,.9)); light('AREA',(-1.8,.8,1.6),60,(.45,.6,1),.8,(0,0,.9)); light('POINT',(0,-.5,1.35),10,(1,.5,.15),.15)
    W,H=520,460; sc.render.film_transparent=True
else:
    hammer(); look((-.08,-2.6,.35),(-.08,0,-.02),86)
    light('AREA',(-1.2,-1.6,1.8),60,(1,.85,.7),1,(-.2,0,0)); light('AREA',(-.5,-.6,-1.5),60,(1,.4,.1),.8,(-.4,0,0)); light('AREA',(1.2,.8,1),40,(.45,.6,1),.8,(0,0,0))
    W,H=460,260; sc.render.film_transparent=True
r=sc.render; r.engine='CYCLES'; r.resolution_x=W; r.resolution_y=H; r.resolution_percentage=scale
sc.cycles.samples=samples; sc.cycles.use_denoising=True; sc.cycles.device='CPU'; sc.cycles.max_bounces=5; sc.cycles.sample_clamp_indirect=4
sc.view_settings.view_transform='Filmic'; 
try: sc.view_settings.look='High Contrast'
except Exception as e: print(e)
r.image_settings.file_format='PNG'; r.image_settings.color_mode='RGBA'
import os
r.filepath=os.path.join(os.getcwd(),mode+'.png'); bpy.ops.render.render(write_still=True)
