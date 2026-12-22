// The first Annex B access unit includes VideoToolbox's VPS, SPS and PPS.
// Discover the coded and visible dimensions before creating a Windows
// decoder: starting with a guessed 720p aperture can crop every frame.
function hevcGeometry(bytes) {
  function invalid() { throw Error('无法读取 H.265 窗口尺寸') }
  let start=-1
  for (let i=2;i+2<bytes.length && i<65536;i++) {
    if (bytes[i]===1 && bytes[i-1]===0 && bytes[i-2]===0 && ((bytes[i+1]>>1)&63)===33) {
      start=i+3
      break
    }
  }
  if (start<0) invalid()
  const rbsp=[]
  for (let i=start;i<bytes.length && rbsp.length<256;i++) {
    if (i>=start+2 && bytes[i-1]===0 && bytes[i-2]===0) {
      if (bytes[i]===3) continue
      if (bytes[i]===1) break
    }
    rbsp.push(bytes[i])
  }
  let bit=0
  function read(n) {
    if (bit+n>rbsp.length*8) invalid()
    let value=0
    for (let j=0;j<n;j++,bit++) value=2*value+((rbsp[bit>>3]>>(7-(bit&7)))&1)
    return value
  }
  function ue() {
    let zeros=0
    while (!read(1)) if (++zeros>16) invalid()
    return 2**zeros-1+read(zeros)
  }
  read(4)
  const layers=read(3)
  read(1)
  bit+=96 // general profile_tier_level
  const flags=Array.from({length:layers},()=>[read(1),read(1)])
  if (layers) bit+=(8-layers)*2
  for (const [profile,level] of flags) bit+=profile*88+level*8
  ue() // sps_seq_parameter_set_id
  if (ue()!==1) invalid() // the capture helper always produces 4:2:0
  const codedWidth=ue(), codedHeight=ue()
  let x=0,y=0,right=0,bottom=0
  if (read(1)) { x=ue()*2;right=ue()*2;y=ue()*2;bottom=ue()*2 }
  const width=codedWidth-x-right, height=codedHeight-y-bottom
  if (width<2 || height<2 || codedWidth>4096 || codedHeight>4096 || width*height>8294400) invalid()
  return {codedWidth,codedHeight,x,y,width,height}
}
