const kind = location.pathname.split('/').pop();
const root = document.querySelector('main');
document.querySelector('header').textContent += ' · ' + kind;
const counters = {};
const increment = key => { counters[key] = (counters[key] ?? 0) + 1; };
const notify = (state, detail) => parent.postMessage({ miyooHeavy: state, kind, detail }, '*');

function dom20k() {
  root.className = 'cards';
  const template = document.createElement('template');
  const cards = Array.from({ length: 5000 }, (_, i) =>
    '<article><b>记录 ' + i + '</b><span>分类 ' + i % 37 + '</span><i></i></article>');
  template.innerHTML = cards.join('');
  root.append(template.content);
  counters.elements = root.querySelectorAll('*').length;
}

function anim() {
  root.className = 'motion';
  for (let i = 0; i < 48; i++) {
    const tile = document.createElement('b');
    tile.textContent = '动态 ' + i;
    tile.style.left = (i % 4) * 23 + '%';
    tile.style.top = Math.floor(i / 4) * 8 + '%';
    tile.style.animationDelay = -(i % 13) * 0.13 + 's';
    root.append(tile);
  }
  counters.animatedElements = root.getAnimations({ subtree: true }).length;
}

function animate(draw) {
  function tick(time) {
    draw(time / 1000);
    increment('draws');
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

function makeCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = 780;
  canvas.height = 1480;
  return canvas;
}

function gl() {
  const canvas = makeCanvas();
  root.append(canvas);
  const g = canvas.getContext('webgl');
  if (!g) throw new Error('WebGL 上下文不可用');
  const program = g.createProgram();
  const sources = [
    [g.VERTEX_SHADER, 'attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}'],
    [g.FRAGMENT_SHADER, `precision mediump float; uniform float t;
      void main(){vec2 p=gl_FragCoord.xy/780.; float a=0.;
      for(int i=1;i<=10;i++){float f=float(i); a+=sin(p.x*f+t)*cos(p.y*f-t)/f;}
      gl_FragColor=vec4(.5+.4*sin(a+t),.5+.4*cos(a+2.*p.x),.6+.3*sin(a+p.y),1.);}`],
  ];
  for (const [type, source] of sources) {
    const shader = g.createShader(type);
    g.shaderSource(shader, source);
    g.compileShader(shader);
    if (!g.getShaderParameter(shader, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(shader));
    g.attachShader(program, shader);
  }
  g.linkProgram(program);
  if (!g.getProgramParameter(program, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(program));
  g.useProgram(program);
  g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
  g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);
  const position = g.getAttribLocation(program, 'p');
  g.enableVertexAttribArray(position);
  g.vertexAttribPointer(position, 2, g.FLOAT, false, 0, 0);
  const time = g.getUniformLocation(program, 't');
  canvas.addEventListener('webglcontextlost', () => notify('error', 'WebGL 上下文丢失'));
  animate(t => { g.uniform1f(time, t % 200); g.drawArrays(g.TRIANGLES, 0, 3); });
}

function animatedCanvas() {
  const canvas = makeCanvas();
  const g = canvas.getContext('2d');
  animate(t => {
    g.fillStyle = '#162f49';
    g.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < 180; i++) {
      const x = (i * 19 + t * 140) % canvas.width;
      const y = (i * 79 + t * 95) % canvas.height;
      g.fillStyle = 'hsla(' + (i * 19 % 360) + ' 85% 65% / .65)';
      g.beginPath();
      g.ellipse(x, y, 28 + i % 45, 22 + i % 28, t % 6.28, 0, 2 * Math.PI);
      g.fill();
    }
  });
  return canvas;
}

async function video() {
  const canvas = animatedCanvas();
  const video = document.createElement('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.srcObject = canvas.captureStream(30);
  root.append(video);
  await video.play();
  function presented() {
    increment('videoFrames');
    video.requestVideoFrameCallback(presented);
  }
  video.requestVideoFrameCallback(presented);
}

function cpu(period, duration) {
  root.textContent = '周期 ' + period + ' ms，忙等 ' + duration + ' ms';
  setInterval(() => {
    const end = performance.now() + duration;
    while (performance.now() < end) {}
    increment('busyRuns');
  }, period);
}

async function images() {
  root.className = 'images';
  const canvas = new OffscreenCanvas(780, 1200);
  const g = canvas.getContext('2d');
  const initialDecodes = [];
  for (let i = 0; i < 40; i++) {
    canvas.height = 700 + i % 6 * 100;
    const gradient = g.createLinearGradient(0, 0, 780, canvas.height);
    gradient.addColorStop(0, 'hsl(' + i * 37 % 360 + ' 70% 35%)');
    gradient.addColorStop(1, '#dfeaf1');
    g.fillStyle = gradient;
    g.fillRect(0, 0, 780, canvas.height);
    for (let j = 0; j < 180; j++) {
      g.fillStyle = 'hsla(' + (j * 31 + i * 19) % 360 + ' 80% 48% / .6)';
      g.fillRect((j * 229 + i * 17) % 780, j * 199 % canvas.height, 30 + j % 280, 15 + j % 110);
    }
    g.font = '72px system-ui';
    g.fillStyle = '#fff';
    g.fillText('图像 ' + (i + 1), 40, 120);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: .8 });
    const img = new Image(780, canvas.height);
    img.style.height = 'auto';
    img.loading = i < 8 ? 'eager' : 'lazy';
    const url = URL.createObjectURL(blob);
    img.onload = () => { URL.revokeObjectURL(url); increment('imageLoads'); };
    img.src = url;
    root.append(img);
    if (i < 8) initialDecodes.push(img.decode());
  }
  await Promise.all(initialDecodes);
  counters.images = root.children.length;
}

async function poll() {
  const rows = Array.from({ length: 32 }, () => root.appendChild(document.createElement('p')));
  const output = document.createElement('output');
  root.prepend(output);
  const socket = new WebSocket('ws://' + location.host + '/heavy-ws');
  socket.addEventListener('message', event => {
    increment('messages');
    rows[counters.messages % rows.length].textContent = '消息 ' + event.data;
  });
  async function fetchUpdate() {
    try {
      const response = await fetch('/heavy-poll');
      if (!response.ok) throw new Error('轮询状态 ' + response.status);
      output.textContent = '轮询 ' + (await response.json()).time;
      increment('fetches');
    } catch (error) { notify('error', String(error)); }
  }
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
  });
  await fetchUpdate();
  setInterval(fetchUpdate, 200);
}

const workloads = {
  dom20k, anim, gl, video, images, poll,
  cv2d: () => root.append(animatedCanvas()),
  cpu30: () => cpu(100, 30),
  cpu100: () => cpu(300, 100),
};

try {
  await workloads[kind]();
  notify('ready', counters);
  addEventListener('message', event => {
    if (event.source === parent && event.data === 'miyooHeavy:sample') notify('sample', counters);
  });
} catch (error) {
  root.textContent = String(error);
  notify('error', String(error));
}
