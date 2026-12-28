/* ScoreMotion 3D 可视化音符跳动系统 - Three.js 引擎 */
"use strict";

/* ================= 全局状态 ================= */
const S = {
  scores: [],
  current: null,      // {score, notes, pitches, objects}
  playhead: 0,
  playing: false,
  rate: 1.0,
  volume: 0.7,
  follow: true,       // 镜头跟随
  nextIdx: 0,
};

/* ================= 视效设置（localStorage 持久化） ================= */
const FX = {
  theme: localStorage.getItem("fx_theme") || "light",
  ballColor: localStorage.getItem("fx_ballColor") || "auto",
  ballStyle: localStorage.getItem("fx_ball") || "classic",
  ballSize: parseFloat(localStorage.getItem("fx_ballSize")) || 1,
  trailStyle: localStorage.getItem("fx_trail") || "dots",
  trailLen: parseFloat(localStorage.getItem("fx_trailLen")) || 1,
  particles: localStorage.getItem("fx_particles") !== "0",
  timbre: localStorage.getItem("fx_timbre") || "grand",
};
function saveFx() {
  localStorage.setItem("fx_theme", FX.theme);
  localStorage.setItem("fx_ballColor", FX.ballColor);
  localStorage.setItem("fx_ball", FX.ballStyle);
  localStorage.setItem("fx_ballSize", String(FX.ballSize));
  localStorage.setItem("fx_trail", FX.trailStyle);
  localStorage.setItem("fx_trailLen", String(FX.trailLen));
  localStorage.setItem("fx_particles", FX.particles ? "1" : "0");
  localStorage.setItem("fx_timbre", FX.timbre);
}

/* ================= 音频引擎 ================= */
let audioCtx = null, masterGain = null;
let activeNodes = [];
let schedTimer = null;

function ensureAudio() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const comp = audioCtx.createDynamicsCompressor();
    comp.threshold.value = -18;
    masterGain = audioCtx.createGain();
    masterGain.gain.value = S.volume;
    masterGain.connect(comp);
    comp.connect(audioCtx.destination);
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
}

function midiToFreq(p) { return 440 * Math.pow(2, (p - 69) / 12); }

/* 八种钢琴音色：泛音层 [波形, 频率倍率, 音量, 失谐音分] + 包络 + 滤波。
   大三角/明亮/电三角 = 声学系；Rhodes/Wurlitzer = 电钢系；羽管键琴/克拉维尼特 = 拨弦快速衰减系 */
const TIMBRES = {
  grand:  { layers: [["triangle", 1, 1.0, 0], ["sine", 2, 0.32, 0], ["sine", 3, 0.10, 0]], a: 0.006, d: [0.35, 0.45], rel: 0.50, cut: 6,  cutMax: 8200 },
  bright: { layers: [["triangle", 1, 0.80, 0], ["sawtooth", 1, 0.30, 0], ["sine", 2, 0.35, 0], ["sine", 3, 0.14, 0]], a: 0.005, d: [0.30, 0.42], rel: 0.45, cut: 9,  cutMax: 11000 },
  egrand: { layers: [["square", 1, 0.42, 0], ["sine", 1, 0.70, 0], ["sine", 2, 0.25, 0]], a: 0.006, d: [0.30, 0.50], rel: 0.40, cut: 7,  cutMax: 7000 },
  honky:  { layers: [["triangle", 1, 0.90, -14], ["triangle", 1, 0.90, 14], ["sine", 2, 0.22, 0], ["sine", 3, 0.10, 0]], a: 0.006, d: [0.28, 0.45], rel: 0.40, cut: 7,  cutMax: 8000 },
  rhodes: { layers: [["sine", 1, 1.00, 0], ["sine", 2, 0.18, 0], ["sine", 14, 0.06, 0]], a: 0.008, d: [0.40, 0.30], rel: 0.55, cut: 5,  cutMax: 5500 },
  wurly:  { layers: [["sine", 1, 0.90, 0], ["square", 1, 0.18, 0], ["sine", 2, 0.30, 0], ["sine", 3, 0.08, 0]], a: 0.007, d: [0.32, 0.35], rel: 0.45, cut: 6,  cutMax: 6500 },
  harpsi: { layers: [["sawtooth", 1, 0.55, 0], ["sawtooth", 2, 0.25, 0], ["square", 1, 0.20, 0]], a: 0.003, d: [0.18, 0.12], rel: 0.25, cut: 10, cutMax: 12000 },
  clav:   { layers: [["square", 1, 0.50, 0], ["sawtooth", 1, 0.40, 0], ["sine", 2, 0.20, 0]], a: 0.002, d: [0.20, 0.18], rel: 0.30, cut: 8,  cutMax: 9000 },
};

function scheduleNote(note, when) {
  const T = TIMBRES[FX.timbre] || TIMBRES.grand;
  const dur = Math.max(note.duration / S.rate, 0.06);
  const vel = Math.max(0.15, note.velocity / 127);
  const peak = 0.22 * vel;
  const f0 = midiToFreq(note.pitch);

  const filt = audioCtx.createBiquadFilter();
  filt.type = "lowpass";
  filt.frequency.value = Math.min(f0 * T.cut, T.cutMax);

  const g = audioCtx.createGain();
  g.connect(filt); filt.connect(masterGain);

  const oscs = [];
  for (const [type, ratio, vol, det] of T.layers) {
    const o = audioCtx.createOscillator();
    o.type = type;
    o.frequency.value = f0 * ratio;
    if (det) o.detune.value = det;
    const lg = audioCtx.createGain();
    lg.gain.value = vol;
    o.connect(lg); lg.connect(g);
    oscs.push(o);
  }

  // 包络：起音 → 指数衰减到延音电平 → 音符结束释音。
  // 羽管键琴/克拉维尼特 d 短且 dTo 低，天然是拨弦式快速消散
  const t = when;
  const dT = Math.min(T.d[0], dur * 0.8);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + T.a);
  g.gain.exponentialRampToValueAtTime(Math.max(peak * T.d[1], 0.001), t + T.a + dT);
  g.gain.setTargetAtTime(0, t + dur, T.rel / 3);

  const stopAt = t + dur + T.rel * 2 + 0.3;
  oscs.forEach(o => { o.start(t); o.stop(stopAt); });
  activeNodes.push({ osc: oscs, gain: g, stopAt });
  if (activeNodes.length > 96) {
    const now = audioCtx.currentTime;
    activeNodes = activeNodes.filter(n => n.stopAt > now - 1);
  }
}

function stopAllAudio() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  for (const n of activeNodes) {
    try {
      n.gain.gain.cancelScheduledValues(now);
      n.gain.gain.setTargetAtTime(0, now, 0.02);
      n.osc.forEach(o => { try { o.stop(now + 0.1); } catch (e) {} });
    } catch (e) {}
  }
  activeNodes = [];
}

function startScheduler() {
  stopScheduler();
  schedTimer = setInterval(() => {
    if (!S.playing || !S.current) return;
    const notes = S.current.notes;
    const horizon = S.playhead + 0.4;
    while (S.nextIdx < notes.length && notes[S.nextIdx].start < horizon) {
      const n = notes[S.nextIdx];
      const delay = Math.max(0, (n.start - S.playhead) / S.rate);
      scheduleNote(n, audioCtx.currentTime + delay);
      S.nextIdx++;
    }
  }, 60);
}
function stopScheduler() { if (schedTimer) { clearInterval(schedTimer); schedTimer = null; } }

/* ================= 3D 场景 ================= */
const UPSEC = 3.4;       // 每秒世界单位（音符间距拉长）
const LINE_GAP = 1.0;        // 五线谱线间距
const STAFF_SPAN = 4 * LINE_GAP;  // 单谱表宽度（5 条线）
const STAFF_GAP = 2.4;       // 双谱表并列间距
const STAFF_TOTAL = STAFF_SPAN * 2 + STAFF_GAP; // 双谱表总宽度
const CHORD_MAX_VOICES = 8;  // 单个和弦最多可视化的分身球数
const cv = document.getElementById("cv");

const isTouchDevice = window.matchMedia("(pointer: coarse)").matches;
const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isTouchDevice ? 1.5 : 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xf3f6fc);
scene.fog = new THREE.Fog(0xf3f6fc, 45, 110);
const _bgColor = new THREE.Color(0xf3f6fc);

const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 300);
const controls = new THREE.OrbitControls(camera, cv);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minDistance = 6;
controls.maxDistance = 60;

// 灯光
const ambient = new THREE.AmbientLight(0xffffff, 0.72);
scene.add(ambient);
const hemi = new THREE.HemisphereLight(0xffffff, 0xc8d2ea, 0.55);
scene.add(hemi);
const dirLight = new THREE.DirectionalLight(0xffffff, 0.55);
dirLight.position.set(8, 20, 10);
scene.add(dirLight);
const ballLight = new THREE.PointLight(0xffffff, 0, 14); // 跳动球补光
scene.add(ballLight);

function resize() {
  const w = cv.clientWidth, h = cv.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);

function pitchHue(p, minP, maxP) {
  const span = Math.max(1, maxP - minP);
  return 10 + ((p - minP) / span) * 310;
}
// 小球/拖尾/涟漪统一用色：auto = 按音高彩虹；否则纯色（HEX），dl 为亮度微调
function noteColor(n, dl = 0) {
  if (FX.ballColor === "auto") return new THREE.Color(`hsl(${n._hue}, 92%, ${60 + dl}%)`);
  const c = new THREE.Color(FX.ballColor);
  if (dl) c.offsetHSL(0, 0, dl / 100);
  return c;
}
// 半音 → 自然音级（C0=0，每自然音级 +1）；五线谱上的音高位置用音级表示
const STEP_OF_PC = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6];
function diaOf(p) { return (Math.floor(p / 12) - 1) * 7 + STEP_OF_PC[p % 12]; }
function lowerBound(notes, t) {
  let lo = 0, hi = notes.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (notes[mid].start < t) lo = mid + 1; else hi = mid; }
  return lo;
}

/* ---------- 主题（白昼 / 霓虹） ---------- */
// 谱面材质随主题切换：白昼 = 白底黑谱，霓虹 = 暗色地面 + 加色发光谱线与音符
function themeStaffMats(mats) {
  const neon = FX.theme === "neon";
  const { baseMat, lineMat, inkMat } = mats;
  if (neon) {
    baseMat.color.set(0x0d1119); baseMat.roughness = 0.86; baseMat.metalness = 0.15;
    lineMat.color.set(0x8fa8ff); lineMat.opacity = 0.9; lineMat.blending = THREE.AdditiveBlending;
    inkMat.color.set(0xaec4ff); inkMat.opacity = 0.95; inkMat.blending = THREE.AdditiveBlending;
  } else {
    baseMat.color.set(0xfdfefe); baseMat.roughness = 0.94; baseMat.metalness = 0.01;
    lineMat.color.set(0x1a1c22); lineMat.opacity = 0.92; lineMat.blending = THREE.NormalBlending;
    inkMat.color.set(0x14161a); inkMat.opacity = 1; inkMat.blending = THREE.NormalBlending;
  }
  baseMat.needsUpdate = lineMat.needsUpdate = inkMat.needsUpdate = true;
}

function applyTheme() {
  const neon = FX.theme === "neon";
  document.body.classList.toggle("theme-neon", neon);
  const bg = neon ? 0x07090f : 0xf3f6fc;
  scene.background.set(bg);
  scene.fog.color.set(bg);
  _bgColor.set(bg);
  ambient.intensity = neon ? 0.5 : 0.72;
  hemi.intensity = neon ? 0.28 : 0.55;
  dirLight.intensity = neon ? 0.4 : 0.55;
  if (S.current && S.current.objects.mats) themeStaffMats(S.current.objects.mats);
  for (const rp of ripplePool) {
    rp.mesh.material.blending = neon ? THREE.AdditiveBlending : THREE.NormalBlending;
    rp.mesh.material.needsUpdate = true;
  }
  applyTrailStyle();
  applyBallStyle();
}

/* ---------- 乐谱场景构建 ---------- */
const sharedSphereGeo = new THREE.SphereGeometry(0.34, 24, 18);

function buildScoreScene(score, notes, pitches) {
  const group = new THREE.Group();
  const minP = pitches.min, maxP = pitches.max;
  const length = score.duration * UPSEC + 8;

  // 双轨大谱表：高音谱表（-Z 侧，远离镜头）与低音谱表（+Z 侧）并列，各有 5 条实线
  // 高音谱底线 E4（dia=30），低音谱底线 G2（dia=18）；st.z0 为最上面一条线
  const treble = { d0: 30, z0: -STAFF_TOTAL / 2 };
  const bass = { d0: 18, z0: -STAFF_TOTAL / 2 + STAFF_SPAN + STAFF_GAP };
  const staffOf = p => (p >= 60 ? treble : bass);
  const noteZ = p => {
    const st = staffOf(p);
    const d = Math.max(st.d0 - 2, Math.min(st.d0 + 10, diaOf(p))); // 允许上下各出线 1 级
    return (st.z0 + STAFF_SPAN) - (d - st.d0) * (LINE_GAP / 2);
  };

  // 地面基底（白昼纯白 / 霓虹暗色）
  const baseMat = new THREE.MeshStandardMaterial({ color: 0xfdfefe, roughness: 0.94, metalness: 0.01 });
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(length + 14, 0.3, STAFF_TOTAL + 5),
    baseMat
  );
  base.position.set(length / 2 - 4, -0.15, 0);
  group.add(base);

  // 两个五线谱：各 5 条实线，横向贯穿整个谱面
  const bpm = score.bpm || 100;
  const spb = 60 / bpm;
  const staffPts = [];
  for (const st of [treble, bass]) {
    for (let i = 0; i < 5; i++) {
      const z = st.z0 + i * LINE_GAP;
      staffPts.push(-4, 0.026, z, length - 4, 0.026, z);
    }
  }
  const lineMat = new THREE.LineBasicMaterial({ color: 0x1a1c22, transparent: true, opacity: 0.92 });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(staffPts, 3));
  group.add(new THREE.LineSegments(g, lineMat));

  // 每个音符的轨道 / 谱面位置 / 着色与运行时状态
  for (const n of notes) {
    n._hue = pitchHue(n.pitch, minP, maxP);
    n._z = noteZ(n.pitch);
    n._track = staffOf(n.pitch) === treble ? 0 : 1;
    n._ball = null;
    n._rippled = 0;
  }

  // 跳跃弧线预计算：起点 = 本音符起始位置，落点 = **同音轨**下一个音符的起点位置。
  // 各音轨的球只在自己谱表内跳跃（低音球落低音谱，旋律球落高音谱），不跨轨。
  // 水平与音高方向同时插值，球恰好在下一音符起跳瞬间落地（含休止符跨度的飞行）；
  // 音轨内无后续音符时原地起跳，时值即飞行跨度。
  let maxFlight = 0.1;
  const lastOfTrack = [null, null]; // 反向遍历：各音轨最近的后续音符
  for (let k = notes.length - 1; k >= 0; k--) {
    const n = notes[k];
    const nx = lastOfTrack[n._track];
    n._x0 = n.start * UPSEC;
    n._z0 = n._z;
    if (nx && nx.start > n.start) {
      n._x1 = nx.start * UPSEC;
      n._z1 = nx._z;
      n._span = Math.max(nx.start - n.start, 0.05);
    } else {
      // 音轨内无后续音符，或与同轨音符同拍（和弦）：原地起跳
      n._x1 = n._x0;
      n._z1 = n._z0;
      n._span = Math.max(n.duration, 0.05);
    }
    n._landT = n.start + n._span;
    if (n._span > maxFlight) maxFlight = n._span;
    lastOfTrack[n._track] = n;
  }

  // ===== 跳跃事件：每个声部各自一条独立球流 =====
  // 同一声部同一时刻的音符集合为一个事件（单音=1球，和弦=多球）。
  // 高音/低音分开成事件，低音声部不会再被高音和弦吞并 —— 两个声部各有球在跳。
  const trackEvents = [[], []];
  for (const n of notes) {
    const evs = trackEvents[n._track];
    const last = evs[evs.length - 1];
    if (last && Math.abs(last.start - n.start) < 1e-4) last.notes.push(n);
    else evs.push({ start: n.start, notes: [n] });
  }
  for (const evs of trackEvents) {
    for (const ev of evs) ev.notes.sort((a, b) => a.pitch - b.pitch);
  }
  const jumps = [];
  for (const track of [0, 1]) {
    const evs = trackEvents[track];
    for (let k = 0; k < evs.length; k++) {
      const ev = evs[k];
      const nx = k + 1 < evs.length ? evs[k + 1] : null;
      const endT = nx ? nx.start : ev.start + Math.max(...ev.notes.map(m => m.duration), 0.25);
      const J = {
        track, start: ev.start, end: endT,
        x: ev.start * UPSEC, endX: endT * UPSEC,
        notes: ev.notes,
        zs: ev.notes.map(m => m._z),     // 本事件各音符的真实谱面位置
        nextZs: nx ? nx.notes.map(m => m._z) : null, // 下一事件各音符位置（球要落上去）
        rippled: -1,
      };
      jumps.push(J);
      for (const m of ev.notes) m._chordGroup = J;
      if (endT - ev.start > maxFlight) maxFlight = endT - ev.start;
    }
  }
  jumps.sort((a, b) => a.start - b.start);

  // 音符符号：按乐谱时值补全（全/二分/四分/八分/十六分）+ 符杠连音，
  // 符干/符尾平贴谱面（沿音高方向铺开，不垂直立起），黑白墨色，构建时一次性铺满
  const headGeo = new THREE.CircleGeometry(0.21, 24);
  headGeo.rotateX(-Math.PI / 2);
  const hollowGeo = new THREE.RingGeometry(0.115, 0.21, 24);
  hollowGeo.rotateX(-Math.PI / 2);
  const STEM_LEN = 1.0;
  const stemGeo = new THREE.BoxGeometry(0.05, 0.045, STEM_LEN);
  const flagGeo = new THREE.BoxGeometry(0.3, 0.045, 0.13);
  const inkMat = new THREE.MeshBasicMaterial({ color: 0x14161a, transparent: true, opacity: 1, depthWrite: false });
  const mats = { baseMat, lineMat, inkMat };
  themeStaffMats(mats);
  if (notes.length <= 1500) {
    // 第一步：收集每个带符干音符的几何信息
    const items = [];
    for (const n of notes) {
      const beats = n.duration / spb;
      const whole = beats >= 3.5;                 // 全音符：空心无杆
      const half = !whole && beats >= 1.75;       // 二分音符：空心 + 符干
      const short = !whole && !half && beats < 0.875; // 八分或更短 → 可连符杠
      const st = staffOf(n.pitch);
      // 符干方向：低于所在谱表中线（第 3 线）朝上，否则朝下
      const dir = diaOf(n.pitch) <= st.d0 + 4 ? -1 : 1;
      items.push({ n, track: n._track, beats, whole, half, short, dir, x: n.start * UPSEC, z: n._z });
    }
    // 第二步：相邻短音符连成符杠组（同一谱表内、间隔 ≤1 拍、符干同侧、音高同向进行）。
    // 音高变向（上行途中折返下行或反之）即断开符杠——记谱法中连杠只用于同向音组；
    // 整组音高跨度限 4 个线距，符杠紧凑、不会延伸向另一条谱表
    const beamed = new Set();
    const beamGroups = []; // 每组的 {first, last} 索引区间，第四步按此画杠
    for (let i = 0; i < items.length; i++) {
      if (!items[i].short) continue;
      const grp = [i];
      let j = i + 1;
      let grpDir = 0; // 音高进行方向：-1 上行（z 减小）/ +1 下行，0 未定
      while (j < items.length && items[j].short) {
        const a = items[j - 1], b = items[j];
        if (b.x - a.x > spb * UPSEC * 1.15) break;
        if (b.track !== a.track) break;
        if (b.dir !== a.dir) break;
        const step = Math.sign(b.z - a.z);
        if (step !== 0) {
          if (grpDir === 0) grpDir = step;
          else if (step !== grpDir) break; // 音高变向 → 断杠
        }
        if (Math.abs(b.z - a.z) > LINE_GAP * 7) break;
        if (Math.abs(b.z - items[i].z) > LINE_GAP * 4) break; // 整组跨度超限 → 断杠
        grp.push(j); j++;
      }
      if (grp.length >= 2) {
        grp.forEach(k => beamed.add(k));
        beamGroups.push({ first: grp[0], last: grp[grp.length - 1] });
        // 杠线从首音符符干末端连到末音符符干末端，斜度跟随音高走向。
        // 组内音高单调且跨度 ≤4 线距 → 中间音符的自然符干末端落在杠线上或附近，
        // 符干只需微调即可贴合斜杠，钳制仅作极端保护（不再导致脱杠）
        const a0 = items[grp[0]], b0 = items[grp[grp.length - 1]];
        const dz = b0.z - a0.z;
        for (const k of grp) {
          const it = items[k];
          const f = b0.x !== a0.x ? (it.x - a0.x) / (b0.x - a0.x) : 0;
          let tipZ = a0.z + a0.dir * STEM_LEN + dz * f;
          const L = (tipZ - it.z) * it.dir;
          if (L < 0.35) tipZ = it.z + it.dir * 0.35;
          if (L > 2.2) tipZ = it.z + it.dir * 2.2;
          it.tipZ = tipZ;
        }
      }
      i = j - 1;
    }
    // 第三步：绘制符头 / 符干 / 符尾
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const head = new THREE.Mesh(it.whole || it.half ? hollowGeo : headGeo, inkMat);
      head.position.set(it.x, 0.045, it.z);
      head.scale.set(1.25, 1, 0.85);
      group.add(head);
      if (it.whole) continue;
      // 符干末端：连杠音符用斜杠上的贴合点，其余用标准杆长
      const tipZ = it.tipZ != null ? it.tipZ : it.z + it.dir * STEM_LEN;
      const stemLen = Math.max(Math.abs(tipZ - it.z), 0.3);
      const stem = new THREE.Mesh(stemGeo, inkMat);
      stem.scale.z = stemLen / STEM_LEN;
      stem.position.set(it.x + 0.26, 0.04, it.z + (tipZ - it.z) / 2);
      group.add(stem);
      if (!beamed.has(i)) { // 有符杠的音符不再画符尾
        const flags = it.beats < 0.4 ? 2 : 1;
        for (let f = 0; f < flags; f++) {
          const flag = new THREE.Mesh(flagGeo, inkMat);
          flag.position.set(it.x + 0.42, 0.04, tipZ - it.dir * (0.1 + f * 0.17));
          flag.rotation.y = it.dir * -0.5;
          group.add(flag);
        }
      }
    }
    // 第四步：符杠斜条——严格按第二步记录的分组绘制。
    // 此前在这里重新扫描 beamed 集合、只按 x 相邻就合并，把时间上交错的
    // 高音谱组与低音谱组错误连成跨轨长杠（同轨/同向约束全部失效）
    for (const g of beamGroups) {
      const a = items[g.first], b = items[g.last];
      const x0 = a.x + 0.26, x1 = b.x + 0.26;
      const z0 = a.tipZ, z1 = b.tipZ;
      const dx = x1 - x0, dz = z1 - z0;
      const len = Math.max(Math.hypot(dx, dz) + 0.12, 0.3);
      const beam = new THREE.Mesh(new THREE.BoxGeometry(len, 0.045, 0.11), inkMat);
      beam.position.set((x0 + x1) / 2, 0.04, (z0 + z1) / 2);
      beam.rotation.y = -Math.atan2(dz, dx); // 绕 Y 旋转：上行上斜 / 下行下斜 / 平行持平
      group.add(beam);
    }
  }

  return { group, length, staffOf, noteZ, mats, maxFlight, jumps };
}

const textSpriteCache = new Map();
function makeTextSprite(text, color, size) {
  const key = text + color;
  let tex = textSpriteCache.get(key);
  if (!tex) {
    const cnv = document.createElement("canvas");
    cnv.width = 128; cnv.height = 128;
    const c = cnv.getContext("2d");
    c.font = `bold ${size}px sans-serif`;
    c.fillStyle = color;
    c.textAlign = "center"; c.textBaseline = "middle";
    c.fillText(text, 64, 66);
    tex = new THREE.CanvasTexture(cnv);
    textSpriteCache.set(key, tex);
  }
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
}

/* ---------- 涟漪与粒子 ---------- */
const ripplePool = [];
function spawnRipple(x, z, color) {
  let rp = ripplePool.find(r => !r.active);
  if (!rp) {
    rp = {
      mesh: new THREE.Mesh(
        new THREE.RingGeometry(0.5, 0.62, 40),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false })
      ),
      active: false, life: 0,
    };
    rp.mesh.rotation.x = -Math.PI / 2;
    scene.add(rp.mesh);
    ripplePool.push(rp);
  }
  rp.active = true; rp.life = 0;
  rp.mesh.material.color.set(color);
  rp.mesh.position.set(x, 0.05, z);
  rp.mesh.visible = true;
}

const MAX_P = 360;
const pGeo = new THREE.BufferGeometry();
const pPos = new Float32Array(MAX_P * 3);
const pCol = new Float32Array(MAX_P * 3);
pGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3));
pGeo.setAttribute("color", new THREE.BufferAttribute(pCol, 3));
const pMat = new THREE.PointsMaterial({
  size: 0.22, vertexColors: true, transparent: true,
  blending: THREE.AdditiveBlending, depthWrite: false,
});
const points = new THREE.Points(pGeo, pMat);
points.frustumCulled = false;
scene.add(points);
const particles = [];
for (let i = 0; i < MAX_P; i++) particles.push({ active: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, max: 1, color: new THREE.Color() });

function spawnParticles(x, y, z, baseColor, vel) {
  const count = 6 + Math.round((vel / 127) * 6);
  let spawned = 0;
  for (const pt of particles) {
    if (pt.active) continue;
    const ang = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.3;
    const spd = 3 + Math.random() * 6;
    pt.x = x; pt.y = y; pt.z = z;
    pt.vx = Math.cos(ang) * spd * 0.7;
    pt.vy = Math.sin(ang) * spd;
    pt.vz = (Math.random() - 0.5) * 3;
    pt.life = 0;
    pt.max = 0.4 + Math.random() * 0.35;
    pt.color.copy(baseColor).offsetHSL((Math.random() - 0.5) * 0.07, 0, (Math.random() - 0.5) * 0.18);
    pt.active = true;
    if (++spawned >= count) break;
  }
}

/* ---------- 拖尾 ---------- */
const TRAIL_MAX = 1400;
const tGeo = new THREE.BufferGeometry();
const tPos = new Float32Array(TRAIL_MAX * 3);
const tCol = new Float32Array(TRAIL_MAX * 3);
tGeo.setAttribute("position", new THREE.BufferAttribute(tPos, 3));
tGeo.setAttribute("color", new THREE.BufferAttribute(tCol, 3));
const trailPts = new THREE.Points(tGeo, new THREE.PointsMaterial({
  size: 0.3, vertexColors: true, transparent: true,
  depthWrite: false,
}));
trailPts.frustumCulled = false;
scene.add(trailPts);

// 拖尾样式：点阵（普通混合小点）/ 光晕（加色混合大点）/ 光带（连续线）/ 无；霓虹主题下点阵也用加色发光
function applyTrailStyle() {
  const m = trailPts.material;
  const neon = FX.theme === "neon";
  if (FX.trailStyle === "glow" || (neon && FX.trailStyle === "dots")) {
    m.size = FX.trailStyle === "glow" ? 0.42 : 0.34;
    m.blending = THREE.AdditiveBlending;
    m.opacity = 0.95;
  } else {
    // 白昼点阵：稍大一些，叠在浅色谱面上才看得清轨迹
    m.size = 0.3;
    m.blending = THREE.NormalBlending;
    m.opacity = 1;
  }
  m.needsUpdate = true;
}
applyTrailStyle();
const trail = [];
for (let i = 0; i < TRAIL_MAX; i++) trail.push({ active: false, x: 0, y: 0, z: 0, life: 0, max: 1, color: new THREE.Color() });

function spawnTrail(x, y, z, color, max) {
  for (const pt of trail) {
    if (pt.active) continue;
    pt.x = x + (Math.random() - 0.5) * 0.04;
    pt.y = y + (Math.random() - 0.5) * 0.04;
    pt.z = z + (Math.random() - 0.5) * 0.04;
    pt.life = 0;
    // 轨迹点存活时间 ≥ 音符时值：整条跳跃弧线（起跳→落下）始终完整可见，
    // 否则长时值音符（如低音声部）只能显示局部弧线，看起来没有落下轨迹
    pt.max = max || 0.45;
    pt.color.set(color);
    pt.active = true;
    return;
  }
}

/* ---------- 光带拖尾（连续线，跟随球轨迹） ---------- */
const RIBBON_MAX = 30;
const ribbonMap = new Map(); // key(note 或分身球 mesh) -> {line, geo, pos, col, mat, fade, owner}
const ribbonGroup = new THREE.Group();
scene.add(ribbonGroup);

function getRibbon(key) {
  let r = ribbonMap.get(key);
  if (!r) {
    const pos = new Float32Array(RIBBON_MAX * 3);
    const col = new Float32Array(RIBBON_MAX * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.setDrawRange(0, 0);
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.visible = false;
    r = { line, geo, pos, col, mat, fade: 0, count: 0, owner: null, pushStamp: performance.now() };
    ribbonGroup.add(line);
    ribbonMap.set(key, r);
  }
  return r;
}

// color 为 THREE.Color；owner 仅作标注，淡出改由"距上次写入时间"判断（球池跨 jump 复用，不能用球 visible 判断）
function ribbonPush(key, x, y, z, color, owner) {
  const r = getRibbon(key);
  r.owner = owner || null;
  r.pushStamp = performance.now(); // 本帧活跃标记，超时未写入即淡出
  // 整体左移一位，末端写入当前位置 → 有序连续轨迹线
  r.pos.copyWithin(0, 3);
  const i = (RIBBON_MAX - 1) * 3;
  r.pos[i] = x; r.pos[i + 1] = y; r.pos[i + 2] = z;
  // 颜色整条刷新为球当前颜色（中途换色后旧轨迹同步变色，始终跟随小球）
  _tmpC.copy(color);
  for (let k = 0; k < RIBBON_MAX; k++) {
    const j = k * 3;
    r.col[j] = _tmpC.r; r.col[j + 1] = _tmpC.g; r.col[j + 2] = _tmpC.b;
  }
  r.geo.attributes.position.needsUpdate = true;
  r.geo.attributes.color.needsUpdate = true;
  // 只绘制已写入的顶点段（缓冲区尾部）：未写入顶点在原点(0,0,0)且颜色为黑，
  // 全量绘制会从世界原点拉出一条黑线——这就是此前光带发黑的原因
  if (r.count < RIBBON_MAX) r.count++;
  r.geo.setDrawRange(RIBBON_MAX - r.count, r.count);
  r.line.visible = true;
  r.fade = 1;
  r.mat.opacity = 0.85;
}

function ribbonUpdate(dt) {
  for (const [key, r] of ribbonMap) {
    if (!r.line.visible) continue;
    // 用"距上次写入的时间"判断淡出：球池跨 jump 复用，若用 owner.visible 会导致
    // 球被下一 jump 占用后旧光带永不淡出，画出交叉乱线。
    if (performance.now() - r.pushStamp > 90) {
      r.fade -= dt * 2.2;
      if (r.fade <= 0) {
        ribbonGroup.remove(r.line); r.geo.dispose(); r.mat.dispose();
        ribbonMap.delete(key); // 淡出完成后释放，避免长期播放累积（分身光带 key 随 jump 增长）
        continue;
      }
      r.mat.opacity = 0.85 * r.fade;
    }
  }
}

function clearRibbons() {
  for (const [n, r] of ribbonMap) {
    ribbonGroup.remove(r.line);
    r.geo.dispose();
    r.mat.dispose();
  }
  ribbonMap.clear();
}

const _tmpC = new THREE.Color();
function updateFx(dt) {
  // 拖尾
  let ti = 0;
  for (const pt of trail) {
    if (!pt.active) continue;
    pt.life += dt;
    if (pt.life >= pt.max) { pt.active = false; continue; }
    const k = pt.life / pt.max;
    // 颜色淡出：前 62% 生命周期保持接近原色（拖尾清晰可见），后段加速融向背景
    const fade = k < 0.62 ? k * 0.18 : 0.112 + (k - 0.62) / 0.38 * 0.82;
    tPos[ti * 3] = pt.x; tPos[ti * 3 + 1] = pt.y; tPos[ti * 3 + 2] = pt.z;
    _tmpC.copy(pt.color).lerp(_bgColor, fade);
    tCol[ti * 3] = _tmpC.r; tCol[ti * 3 + 1] = _tmpC.g; tCol[ti * 3 + 2] = _tmpC.b;
    ti++;
  }
  for (; ti < TRAIL_MAX; ti++) {
    tPos[ti * 3] = 0; tPos[ti * 3 + 1] = -50; tPos[ti * 3 + 2] = 0;
    tCol[ti * 3] = _bgColor.r; tCol[ti * 3 + 1] = _bgColor.g; tCol[ti * 3 + 2] = _bgColor.b;
  }
  tGeo.attributes.position.needsUpdate = true;
  tGeo.attributes.color.needsUpdate = true;

  // 粒子（独立计数：此前复用拖尾索引导致粒子从未渲染）
  let pi = 0;
  for (const pt of particles) {
    if (!pt.active) continue;
    pt.life += dt;
    if (pt.life >= pt.max) { pt.active = false; continue; }
    pt.x += pt.vx * dt; pt.y += pt.vy * dt; pt.z += pt.vz * dt;
    pt.vy -= 11 * dt;
    if (pt.y < 0.06) { pt.y = 0.06; pt.vy *= -0.4; pt.vx *= 0.7; }
    const k = pt.life / pt.max;
    pPos[pi * 3] = pt.x; pPos[pi * 3 + 1] = pt.y; pPos[pi * 3 + 2] = pt.z;
    _tmpC.copy(pt.color).lerp(_bgColor, k * 0.9);
    pCol[pi * 3] = _tmpC.r; pCol[pi * 3 + 1] = _tmpC.g; pCol[pi * 3 + 2] = _tmpC.b;
    pi++;
  }
  for (; pi < MAX_P; pi++) {
    pPos[pi * 3] = 0; pPos[pi * 3 + 1] = -50; pPos[pi * 3 + 2] = 0;
    pCol[pi * 3] = _bgColor.r; pCol[pi * 3 + 1] = _bgColor.g; pCol[pi * 3 + 2] = _bgColor.b;
  }
  pGeo.attributes.position.needsUpdate = true;
  pGeo.attributes.color.needsUpdate = true;

  for (const rp of ripplePool) {
    if (!rp.active) continue;
    rp.life += dt;
    const k = rp.life / 0.55;
    if (k >= 1) { rp.active = false; rp.mesh.visible = false; continue; }
    const s = 1 + k * 6;
    rp.mesh.scale.set(s, s, 1);
    rp.mesh.material.opacity = (1 - k) * 0.8;
  }
}

/* ---------- 每帧更新球体 ---------- */
// 小球材质工厂：按 FX.ballStyle 生成不同质感
function ballMaterialFor(n) {
  const neon = FX.theme === "neon";
  const c = noteColor(n);
  const e = noteColor(n, -28);
  let m;
  switch (FX.ballStyle) {
    case "glow":   // 荧光发光：强自发光
      m = new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 0.9, roughness: 0.4, metalness: 0 });
      break;
    case "metal":  // 抛光金属：高金属度低粗糙度
      m = new THREE.MeshStandardMaterial({ color: c, emissive: e, emissiveIntensity: 0.12, roughness: 0.16, metalness: 0.95 });
      break;
    case "glass":  // 通透玻璃：半透明 + 轻自发光
      m = new THREE.MeshStandardMaterial({ color: c, emissive: e, emissiveIntensity: 0.2, roughness: 0.06, metalness: 0.1, transparent: true, opacity: 0.55 });
      break;
    case "candy":  // 哑光糖果：不受光照的纯色扁平
      m = new THREE.MeshBasicMaterial({ color: c });
      break;
    default:       // 经典光泽
      m = new THREE.MeshStandardMaterial({ color: c, emissive: e, roughness: 0.35, metalness: 0.1 });
  }
  m.userData.baseEI = m.emissive ? m.emissiveIntensity : 0;
  // 霓虹主题：暗色场景中球体增强自发光，像参考视频里的光点
  if (neon && m.emissive) {
    m.emissive.copy(c);
    m.userData.baseEI = Math.max(m.userData.baseEI, 0.8);
  }
  return m;
}

// 切换材质：替换已缓存球体的材质
function applyBallStyle() {
  if (!S.current) return;
  for (const n of S.current.notes) {
    if (!n._ball) continue;
    n._ball.material.dispose();
    n._ball.material = ballMaterialFor(n);
  }
  applyChordBallStyle();
}

function getBall(n) {
  if (!n._ball) {
    n._ball = new THREE.Mesh(sharedSphereGeo, ballMaterialFor(n));
    n._ball.visible = false;
    scene.add(n._ball);
  }
  return n._ball;
}

/* ---------- 和弦分身球池 ----------
   全局复用同一组球（同一时刻最多只有一个和弦处于飞行窗口），避免逐音符建球。 */
const chordPool = [];
const _chordProxy = { _hue: 0, pitch: 60 }; // 仅用于生成基础材质，颜色每帧按和弦成员刷新
function getChordBall(i) {
  if (!chordPool[i]) {
    const mesh = new THREE.Mesh(sharedSphereGeo, ballMaterialFor(_chordProxy));
    mesh.visible = false;
    scene.add(mesh);
    chordPool[i] = mesh;
  }
  return chordPool[i];
}
function applyChordBallStyle() {
  for (const b of chordPool) {
    b.material.dispose();
    b.material = ballMaterialFor(_chordProxy);
    b.visible = false;
  }
}
// 每帧把分身球染成对应和弦音的颜色，并让自发光随跳跃高度呼吸
function tintChordBall(mesh, member, arc) {
  const c = noteColor(member);
  const m = mesh.material;
  m.color.copy(c);
  if (m.emissive) {
    if (FX.theme === "neon") m.emissive.copy(c);
    else m.emissive.copy(noteColor(member, -28));
    m.emissiveIntensity = (m.userData.baseEI || 0.45) * (0.45 + arc * 0.6) / 0.45;
  }
}
const _clamp01 = k => Math.min(Math.max(k, 0), 1);
const _smoothstep = k => { k = _clamp01(k); return k * k * (3 - 2 * k); };

// 当前跳跃的主球信息，供补光灯跟随
let chordActive = null;
// 每个声部一条独立球流：球从本音符真实谱面位置飞向下一事件对应音符的真实位置。
// 形态随下一事件平滑过渡：单音→和弦=分身，和弦→和弦=各自跳，和弦→单音=聚合。
function updateJumps(dt) {
  chordActive = null;
  const hideAll = () => { for (const b of chordPool) b.visible = false; };
  if (!S.current) { hideAll(); return; }
  const jumps = S.current.jumps;
  if (!jumps || !jumps.length) { hideAll(); return; }

  const t = S.playhead;
  let bi = 0; // 球池游标：两个声部可能同时处于跳跃窗口
  for (const J of jumps) {
    if (J.start > t + 1e-4) break;      // jumps 按 start 升序
    if (t >= J.end) continue;           // 已落地
    const N = J.notes.length;            // 本事件音数
    const M = J.nextZs ? J.nextZs.length : N; // 下一事件音数（无后续则保持形态）
    const B = Math.min(Math.max(N, M), CHORD_MAX_VOICES); // 需要的球数（取两端较大值）
    const u = _clamp01((t - J.start) / Math.max(J.end - J.start, 0.05));
    const arc = Math.sin(Math.PI * u);
    const morph = _smoothstep(u);        // 形态过渡曲线
    const jumpH = Math.min(2.2 + J.notes[0].duration * 3.4, 4.5);
    const bx = J.x + (J.endX - J.x) * u;
    const baseY = 0.34 * FX.ballSize + arc * jumpH;

    for (let i = 0; i < B; i++) {
      const b = getChordBall(bi++);
      const srcNote = J.notes[Math.min(i, N - 1)];
      // 位置：从本音符真实音高位置飞向下一事件对应音符的真实音高位置
      const z0 = J.zs[Math.min(i, N - 1)];
      const z1 = J.nextZs ? J.nextZs[Math.min(i, M - 1)] : z0;
      const pz = z0 + (z1 - z0) * u;
      // 横向/高度轻微展开，避免同音高球完全重叠（不喧宾夺主，保留"落在音符上"的观感）
      const spreadX = (i - (B - 1) / 2) * 0.16;
      const spreadY = Math.sin((i + 1) * Math.PI / (B + 1)) * 0.22;
      const px = bx + spreadX;
      const py = baseY + spreadY;

      // 形态过渡：起跳端本事件有 N 个球、落地端下一事件有 M 个球。
      //   单音→和弦：新球 u=0 时缩为 0，随飞行长大 → 分身；
      //   和弦→单音：多余球随飞行缩小消失 → 聚合；和弦→和弦：全程保留 → 各自跳。
      const grow0 = i < N ? 1 : 0;
      const grow1 = i < M ? 1 : 0;
      const grow = grow0 + (grow1 - grow0) * morph;
      const s = (1 + arc * 0.35) * FX.ballSize * grow * (1 - 0.12 * Math.max(grow0, grow1));
      b.position.set(px, py, pz);
      b.scale.set(s, s, s);
      b.visible = s > 0.02;
      tintChordBall(b, srcNote, arc);
      if (!b.visible) continue;

      // 拖尾：每球各自留点阵；光带模式下每个分身球各留一条独立轨迹（以球对象为 key）
      if (FX.trailStyle === "dots" || FX.trailStyle === "glow") {
        const trailLife = Math.min(Math.max(srcNote.duration * 1.2, 0.55), 2.4) * FX.trailLen;
        const col = noteColor(srcNote, -2);
        for (let d = 0; d < 4; d++) spawnTrail(px, py, pz, col, trailLife);
      } else if (FX.trailStyle === "ribbon") {
        // key 用 声部+jump+球序号：两个声部可能同一时刻起跳(start 相同)，
        // 若不含 track 则 key 冲突 → 两个声部的球共用一条光带，在两球间拉出横线。
        ribbonPush(`j${J.track}:${J.start.toFixed(4)}:${i}`, px, py, pz, noteColor(srcNote, -2), b);
      }
      // 起跳瞬间的涟漪与粒子（主球触发一次）
      if (i === 0 && FX.particles && u < 0.15 && J.rippled !== Math.floor(t * 2)) {
        J.rippled = Math.floor(t * 2);
        spawnRipple(bx, z0, noteColor(srcNote, 4));
        spawnParticles(bx, 0.3, z0, noteColor(srcNote), srcNote.velocity);
      }
      if (i === 0) chordActive = { ball: b, color: noteColor(srcNote, 2) };
    }
  }
  for (; bi < chordPool.length; bi++) chordPool[bi].visible = false;
}

let prevActiveBalls = [];
// 补光灯跟随当前主球（由分身跳跃逻辑 updateJumps 提供）
function setBallLight(lit) {
  if (lit) {
    ballLight.position.set(lit.ball.position.x, lit.ball.position.y + 1.2, lit.ball.position.z);
    ballLight.color.copy(lit.color);
    ballLight.intensity = 1.4;
  } else {
    ballLight.intensity = 0;
  }
}
function updateBalls(dt) {
  if (!S.current) return;
  // 分身聚合（唯一模式）：全部音符由"按声部独立的跳跃事件流"统一绘制，两个声部各有球
  for (const b of prevActiveBalls) b.visible = false;
  prevActiveBalls = [];
  updateJumps(dt);
  setBallLight(chordActive);
}

/* ---------- 渲染循环 ---------- */
let lastFrame = performance.now();

function animate(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.1);
  lastFrame = now;

  if (S.playing && S.current) {
    S.playhead += dt * S.rate;
    if (S.playhead >= S.current.score.duration + 1.2) stopPlayback();
  }

  updateBalls(dt);
  updateFx(dt);
  ribbonUpdate(dt);

  if (S.current) {
    const hitX = S.playhead * UPSEC;

    // 相机跟随（保持用户旋转/缩放角度，只平移 X）
    if (S.follow) {
      const targetX = hitX + 2;
      const dx = targetX - controls.target.x;
      controls.target.x = targetX;
      camera.position.x += dx;
    }
  }
  controls.update();
  renderer.render(scene, camera);

  updateHud();
  requestAnimationFrame(animate);
}

function setCameraDistance(dist) {
  const dir = camera.position.clone().sub(controls.target);
  if (dir.length() < 0.01) dir.set(0, 1, 1);
  dir.setLength(dist);
  camera.position.copy(controls.target).add(dir);
}

/* ================= 播放控制 ================= */
const btnPlay = document.getElementById("btnPlay");
function startPlayback() {
  if (!S.current) return;
  ensureAudio();
  S.playing = true;
  S.nextIdx = lowerBound(S.current.notes, S.playhead);
  startScheduler();
  btnPlay.textContent = "⏸";
  fetch(`/api/scores/${S.current.score.id}/plays`, { method: "POST" });
}
function pausePlayback() {
  S.playing = false;
  stopScheduler();
  stopAllAudio();
  btnPlay.textContent = "▶";
}
function stopPlayback() {
  pausePlayback();
  S.playhead = 0;
  if (S.current) {
    const dx = 2 - controls.target.x;
    controls.target.x = 2;
    camera.position.x += dx;
  }
}
function togglePlay() { S.playing ? pausePlayback() : startPlayback(); }

/* ================= 乐谱管理 ================= */
async function loadScores() {
  const res = await fetch("/api/scores");
  S.scores = await res.json();
  renderScoreList();
}

function formatTag(sc) {
  return { midi: "MIDI", text: "文本", demo: "示例", gen: "生成" }[sc.format] || sc.format;
}

function renderScoreList() {
  const list = document.getElementById("scoreList");
  list.innerHTML = "";
  if (!S.scores.length) {
    list.innerHTML = `<div class="empty-list">还没有乐谱<br>生成、导入 MIDI 或试试示例吧 🎶</div>`;
    return;
  }
  for (const sc of S.scores) {
    const card = document.createElement("div");
    card.className = "score-card" + (S.current && S.current.score.id === sc.id ? " active" : "");
    card.innerHTML = `
      <div class="sc-name">${escapeHtml(sc.name)}</div>
      <div class="sc-meta">
        <span class="sc-tag">${formatTag(sc)}</span>
        <span>${sc.noteCount} 音符</span>
        <span>${Math.round(sc.bpm)} BPM</span>
        <span>${sc.duration.toFixed(1)}s</span>
      </div>
      <button class="sc-del" title="删除">✕</button>`;
    card.addEventListener("click", () => selectScore(sc.id));
    card.querySelector(".sc-del").addEventListener("click", (e) => {
      e.stopPropagation();
      delScore(sc.id, sc.name);
    });
    list.appendChild(card);
  }
}

function clearScoreScene() {
  if (!S.current) return;
  scene.remove(S.current.objects.group);
  S.current.objects.group.traverse(obj => {
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material) {
      if (obj.material.map) obj.material.map.dispose();
      obj.material.dispose();
    }
  });
  for (const n of S.current.notes) {
    if (n._ball) { scene.remove(n._ball); n._ball.material.dispose(); }
    const r = ribbonMap.get(n);
    if (r) { ribbonGroup.remove(r.line); r.geo.dispose(); r.mat.dispose(); ribbonMap.delete(n); }
  }
  prevActiveBalls = [];
  for (const b of chordPool) b.visible = false;
  chordActive = null;
  clearRibbons(); // 含以分身球为 key 的和弦光带，避免切谱后残留
}

async function selectScore(id) {
  pausePlayback();
  const res = await fetch(`/api/scores/${id}`);
  if (!res.ok) { toast("加载乐谱失败", true); return; }
  const data = await res.json();
  data.notes.sort((a, b) => a.start - b.start); // 二分查找与调度依赖有序
  clearScoreScene();
  const pitches = {
    min: Math.min(...data.notes.map(n => n.pitch)),
    max: Math.max(...data.notes.map(n => n.pitch)),
  };
  const objects = buildScoreScene(data.score, data.notes, pitches);
  scene.add(objects.group);
  const maxDur = data.notes.reduce((m, n) => Math.max(m, n.duration), 1);
  S.current = { score: data.score, notes: data.notes, pitches, objects, maxDur,
    maxFlight: objects.maxFlight, jumps: objects.jumps };
  S.playhead = 0;

  // 相机就位
  controls.target.set(2, 1.2, 0);
  const dist = parseFloat(document.getElementById("zoom").value);
  camera.position.set(2 - dist * 0.55, dist * 0.62, dist * 0.85);

  document.getElementById("emptyHint").classList.add("hidden");
  document.getElementById("hudName").textContent = data.score.name;
  if (isMobile()) setDrawer(false); // 手机上选完乐谱自动收起抽屉
  document.getElementById("hudInfo").textContent =
    `${data.score.noteCount} 音符 · ${Math.round(data.score.bpm)} BPM · ${data.score.duration.toFixed(1)}s · 音域 ${midiName(pitches.min)}~${midiName(pitches.max)}`;
  renderScoreList();
}

async function delScore(id, name) {
  if (!confirm(`确定删除「${name}」吗？`)) return;
  await fetch(`/api/scores/${id}`, { method: "DELETE" });
  if (S.current && S.current.score.id === id) {
    clearScoreScene();
    S.current = null;
    document.getElementById("emptyHint").classList.remove("hidden");
  }
  toast("已删除");
  loadScores();
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function midiName(p) { return NOTE_NAMES[p % 12] + (Math.floor(p / 12) - 1); }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ================= UI 事件 ================= */
// 侧栏标签页切换
document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tabpane").forEach(p => p.classList.toggle("show", p.id === btn.dataset.tab));
  });
});

btnPlay.addEventListener("click", togglePlay);
document.getElementById("btnStop").addEventListener("click", stopPlayback);
document.getElementById("btnFollow").addEventListener("click", (e) => {
  S.follow = !S.follow;
  e.currentTarget.classList.toggle("off", !S.follow);
});
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
});

document.getElementById("rate").addEventListener("input", (e) => {
  S.rate = parseFloat(e.target.value);
  document.getElementById("rateVal").textContent = S.rate.toFixed(2).replace(/0$/, "") + "x";
  if (S.playing) {
    stopAllAudio();
    S.nextIdx = lowerBound(S.current.notes, S.playhead);
  }
});
document.getElementById("vol").addEventListener("input", (e) => {
  S.volume = parseFloat(e.target.value);
  if (masterGain) masterGain.gain.value = S.volume;
});
document.getElementById("zoom").addEventListener("input", (e) => {
  setCameraDistance(parseFloat(e.target.value));
});

/* ---------- 样式面板（实时生效 + 持久化） ---------- */
function fxLabel(id, val) {
  document.getElementById(id).textContent = val.toFixed(1) + "x";
}
function initFxPanel() {
  document.getElementById("fxTheme").value = FX.theme;
  document.getElementById("fxTimbre").value = FX.timbre;
  document.getElementById("fxBallColor").value = FX.ballColor;
  document.getElementById("fxBall").value = FX.ballStyle;
  document.getElementById("fxBallSize").value = FX.ballSize;
  fxLabel("fxBallSizeVal", FX.ballSize);
  document.getElementById("fxTrail").value = FX.trailStyle;
  document.getElementById("fxTrailLen").value = FX.trailLen;
  fxLabel("fxTrailLenVal", FX.trailLen);
  document.getElementById("fxParticles").checked = FX.particles;
}
document.getElementById("fxTimbre").addEventListener("change", (e) => {
  FX.timbre = e.target.value; saveFx();
});
document.getElementById("fxTheme").addEventListener("change", (e) => {
  FX.theme = e.target.value; saveFx(); applyTheme();
});
document.getElementById("fxBallColor").addEventListener("change", (e) => {
  FX.ballColor = e.target.value; saveFx(); applyBallStyle();
});
document.getElementById("fxBall").addEventListener("change", (e) => {
  FX.ballStyle = e.target.value; saveFx(); applyBallStyle();
});
document.getElementById("fxBallSize").addEventListener("input", (e) => {
  FX.ballSize = parseFloat(e.target.value); fxLabel("fxBallSizeVal", FX.ballSize); saveFx();
});
document.getElementById("fxTrail").addEventListener("change", (e) => {
  FX.trailStyle = e.target.value; saveFx(); applyTrailStyle();
  if (FX.trailStyle !== "ribbon") clearRibbons();
});
document.getElementById("fxTrailLen").addEventListener("input", (e) => {
  FX.trailLen = parseFloat(e.target.value); fxLabel("fxTrailLenVal", FX.trailLen); saveFx();
});
document.getElementById("fxParticles").addEventListener("change", (e) => {
  FX.particles = e.target.checked; saveFx();
});
initFxPanel();

/* ---------- 样式面板：扁平化图标下拉 ---------- */
let fxMenuEl = null;
let fxMenuBtn = null;

function fxOptIconHTML(opt) {
  if (opt.dataset.icon) {
    return '<svg class="fx-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#' + opt.dataset.icon + '"></use></svg>';
  }
  if (opt.dataset.swatch !== undefined) {
    const cls = opt.dataset.swatch === "auto" ? "fx-swatch fx-swatch-auto" : "fx-swatch";
    const bg = opt.dataset.swatch === "auto" ? "" : ' style="background:' + opt.value + '"';
    return '<span class="' + cls + '"' + bg + '></span>';
  }
  return "";
}
function fxSyncBtn(wrap, sel) {
  const opt = sel.options[sel.selectedIndex];
  if (!opt) return;
  const cur = wrap.querySelector(".fx-dd-cur");
  if (cur) cur.innerHTML = fxOptIconHTML(opt) + '<span class="fx-dd-label">' + opt.textContent.trim() + "</span>";
}
function fxPositionMenu() {
  if (!fxMenuEl || !fxMenuBtn) return;
  const r = fxMenuBtn.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight;
  const mw = Math.min(Math.max(r.width, 220), vw - 16);
  fxMenuEl.style.width = mw + "px";
  fxMenuEl.style.left = Math.max(8, Math.min(r.left, vw - mw - 8)) + "px";
  const mh = fxMenuEl.offsetHeight;
  let top = r.bottom + 4;
  if (top + mh > vh - 8) top = Math.max(8, r.top - mh - 4);
  fxMenuEl.style.top = top + "px";
}
function fxOnDocDown(e) {
  if (fxMenuEl && (fxMenuEl.contains(e.target) || (fxMenuBtn && fxMenuBtn.contains(e.target)))) return;
  closeFxMenu();
}
function fxOnKeyDown(e) {
  if (e.key === "Escape") { const btn = fxMenuBtn; closeFxMenu(); if (btn) btn.focus(); }
}
function closeFxMenu() {
  if (!fxMenuEl) return;
  if (fxMenuBtn) { const w = fxMenuBtn.closest(".fx-dd"); if (w) w.classList.remove("open"); }
  fxMenuEl.remove();
  fxMenuEl = null;
  fxMenuBtn = null;
  document.removeEventListener("mousedown", fxOnDocDown, true);
  document.removeEventListener("keydown", fxOnKeyDown, true);
  window.removeEventListener("resize", fxPositionMenu);
  window.removeEventListener("scroll", fxPositionMenu, true);
}
function openFxMenu(btn, sel) {
  closeFxMenu();
  fxMenuBtn = btn;
  const wrap = btn.closest(".fx-dd");
  if (wrap) wrap.classList.add("open");
  const menu = document.createElement("div");
  menu.className = "fx-menu";
  menu.setAttribute("role", "listbox");
  for (const opt of sel.options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "fx-menu-item" + (opt.value === sel.value ? " active" : "");
    item.setAttribute("role", "option");
    item.innerHTML = fxOptIconHTML(opt) + '<span class="fx-dd-label">' + opt.textContent.trim() + "</span>";
    item.addEventListener("click", () => {
      if (sel.value !== opt.value) {
        sel.value = opt.value;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      fxSyncBtn(wrap, sel);
      closeFxMenu();
      btn.focus();
    });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  fxMenuEl = menu;
  fxPositionMenu();
  document.addEventListener("mousedown", fxOnDocDown, true);
  document.addEventListener("keydown", fxOnKeyDown, true);
  window.addEventListener("resize", fxPositionMenu);
  window.addEventListener("scroll", fxPositionMenu, true);
}
function enhanceFxSelect(sel) {
  if (!sel || sel.dataset.fxEnhanced) return;
  sel.dataset.fxEnhanced = "1";
  const wrap = document.createElement("div");
  wrap.className = "fx-dd";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "fx-dd-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  const cur = document.createElement("span");
  cur.className = "fx-dd-cur";
  btn.appendChild(cur);
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(btn);
  wrap.appendChild(sel);
  sel.classList.add("fx-dd-native");
  sel.tabIndex = -1;
  sel.setAttribute("aria-hidden", "true");
  fxSyncBtn(wrap, sel);
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (fxMenuEl && fxMenuBtn === btn) { closeFxMenu(); return; }
    openFxMenu(btn, sel);
  });
}
["fxTimbre", "fxTheme", "fxBallColor", "fxBall", "fxTrail"].forEach((id) => enhanceFxSelect(document.getElementById(id)));

/* ---------- 移动端抽屉侧栏 ---------- */
const isMobile = () => window.matchMedia("(max-width: 900px)").matches;
function setDrawer(open) {
  document.body.classList.toggle("drawer-open", open);
}
document.getElementById("btnMenu").addEventListener("click", () => {
  setDrawer(!document.body.classList.contains("drawer-open"));
});
document.getElementById("backdrop").addEventListener("click", () => setDrawer(false));

// 进度条
const seekEl = document.getElementById("seek");
let seeking = false;
seekEl.addEventListener("pointerdown", () => { seeking = true; });
seekEl.addEventListener("input", (e) => {
  if (!S.current) return;
  const k = e.target.value / 1000;
  S.playhead = k * S.current.score.duration;
  if (S.playing) {
    stopAllAudio();
    S.nextIdx = lowerBound(S.current.notes, S.playhead);
  }
});
seekEl.addEventListener("change", () => { seeking = false; });

// MIDI 上传
document.getElementById("midiFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append("file", file);
  toast("正在解析 MIDI ...");
  const res = await fetch("/api/scores/midi", { method: "POST", body: fd });
  const data = await res.json();
  if (!res.ok) { toast(data.error || "导入失败", true); }
  else { toast(`已导入「${data.name}」（${data.noteCount} 音符）`); await loadScores(); await selectScore(data.id); }
  e.target.value = "";
});

// 文本导入
document.getElementById("btnText").addEventListener("click", async () => {
  const name = document.getElementById("textName").value.trim() || "文本乐谱";
  const text = document.getElementById("textInput").value.trim();
  const bpm = parseFloat(document.getElementById("textBpm").value) || 100;
  if (!text) { toast("请输入音符序列", true); return; }
  const res = await fetch("/api/scores/text", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, text, bpm }),
  });
  const data = await res.json();
  if (!res.ok) { toast(data.error || "导入失败", true); return; }
  toast(`已导入「${data.name}」（${data.noteCount} 音符）`);
  await loadScores();
  await selectScore(data.id);
});

// 生成乐谱
document.getElementById("btnGen").addEventListener("click", async () => {
  const body = {
    name: "",
    key: document.getElementById("genKey").value,
    scale: document.getElementById("genScale").value,
    style: document.getElementById("genStyle").value,
    bpm: parseFloat(document.getElementById("genBpm").value) || 110,
    bars: parseInt(document.getElementById("genBars").value) || 8,
    density: parseFloat(document.getElementById("genDensity").value),
    bass: document.getElementById("genBass").checked,
    seed: 0,
  };
  toast("正在生成乐谱 ...");
  const res = await fetch("/api/scores/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) { toast(data.error || "生成失败", true); return; }
  toast(`已生成「${data.name}」（${data.noteCount} 音符）`);
  await loadScores();
  await selectScore(data.id);
});

/* ================= HUD / Toast ================= */
function updateHud() {
  if (S.current) {
    document.getElementById("hudTime").textContent =
      S.playhead.toFixed(1) + "s / " + S.current.score.duration.toFixed(1) + "s";
    if (!seeking) {
      seekEl.value = Math.round(S.playhead / Math.max(S.current.score.duration, 0.01) * 1000);
    }
  }
}

let toastTimer = null;
function toast(msg, isErr) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = isErr ? "err show" : "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ""; }, 2600);
}

/* ================= 启动 ================= */
resize();
camera.position.set(-8, 12, 18);
controls.target.set(2, 1.2, 0);
applyTheme();
requestAnimationFrame(animate);
loadScores();
