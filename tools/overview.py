"""浅間山の1m DEMタイルを10mに間引いて全体図(陰影図)を作る。原本は読むだけ。"""
import sys, glob, os, numpy as np, rasterio
from rasterio.enums import Resampling
src = sys.argv[1]; out = sys.argv[2]; step = 10
files = sorted(glob.glob(os.path.join(src, '*.tif')))
bs = []
for f in files:
    with rasterio.open(f) as d: bs.append(d.bounds)
x0=min(b.left for b in bs); x1=max(b.right for b in bs); y0=min(b.bottom for b in bs); y1=max(b.top for b in bs)
W=int((x1-x0)/step); H=int((y1-y0)/step)
z=np.full((H,W),np.nan,np.float32)
for i,f in enumerate(files):
    with rasterio.open(f) as d:
        a=d.read(1,out_shape=(int(d.height/step),int(d.width/step)),resampling=Resampling.average).astype(np.float32)
        a[a<=0]=np.nan
        b=d.bounds; c=int((b.left-x0)/step); r=int((y1-b.top)/step)
        sl=z[r:r+a.shape[0],c:c+a.shape[1]]; m=~np.isnan(a); sl[m]=a[m]
    if i%20==0: print(i,len(files),flush=True)
np.save(out, z); print('bounds',x0,y0,x1,y1,z.shape)
