import numpy as np, sys
from PIL import Image
z=np.load('work/asama_10m.npy'); m=np.isnan(z); zf=np.where(m,np.nanmin(z),z)
gy,gx=np.gradient(zf,10); hs=np.clip(( -gx*0.5 + gy*0.5 + 1)/np.sqrt(1+gx**2+gy**2),0,1)
n=(zf-np.nanmin(z))/(np.nanmax(z)-np.nanmin(z))
rgb=np.stack([hs*(0.5+0.5*n),hs*(0.7+0.3*(1-n)),hs*0.6],-1); rgb[m]=1
img=Image.fromarray((rgb*255).astype(np.uint8))
# grid lines every 2km
a=np.array(img)
for i in range(0,a.shape[0],150): a[i,:]=[255,0,0]
for j in range(0,a.shape[1],200): a[:,j]=[255,0,0]
Image.fromarray(a).resize((1500,1725)).save('work/overview.png'); print(np.nanmin(z),np.nanmax(z))
