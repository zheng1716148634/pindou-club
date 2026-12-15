/**
 * 液态玻璃运行时。
 *
 * 负责三件事：
 * 1. 明暗主题（写入 <html data-theme>，主题色同步到 meta）
 * 2. 指针跟随的镜面高光（--mx / --my）
 * 3. 真折射（透镜）档——默认关闭，需用户显式开启
 *
 * ⚠️ 折射档的纪律（来自 Skill 实测结论）：
 * · 只有 Chromium 走得通，Safari 会整条丢弃含 url() 的混合声明；
 * · 位移必须「向内采样」才是凸透镜放大，向外是缩小镜，观感是错的；
 * · 中心模糊必须 ≤4px，否则位移细节被糊死、折射直接消失；
 * · 背景必须有高频细节（点阵 / 颗粒），否则玻璃弯了也看不出来。
 * 本项目的背景场景层正好带点阵与颗粒，所以折射档在这里是真能看见的。
 */

const THEME_KEY = 'xiaoxuan:theme';

export type Theme = 'light' | 'dark';

/** 透镜参数：改这几个数就能调折射强度 */
const LENS = {
  /** 边缘最大位移（px），凸透镜放大方向；超过 80 会撕裂 */
  scale: 52,
  /** 边缘带厚度（占短边一半比例），iOS 玻璃边缘带较宽 */
  edge: 0.3,
  /** 三通道位移差比例，产生彩虹边 */
  chroma: 0.05,
  /** 中心模糊，玻璃接近清晰 */
  centerBlur: 3,
  /** 贴图通道相对 128 中性的最大偏移 */
  k: 118,
  /** 位移贴图的最大边长。贴图是平滑 SDF，放大到几百像素足够，
   *  再大只会白烧 CPU（大页脚动辄几十万像素）。 */
  mapMax: 512,
};

export function readStoredTheme(): Theme | null {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    return raw === 'light' || raw === 'dark' ? raw : null;
  } catch {
    return null;
  }
}

/** 首次访问跟随系统，用户手动切过之后以用户选择为准 */
export function preferredTheme(): Theme {
  const stored = readStoredTheme();
  if (stored) return stored;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', theme === 'dark' ? '#14111a' : '#fdf9f6');
  }
}

export function storeTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* 隐私模式下写不了，忽略 */
  }
}

export function setTheme(theme: Theme): void {
  applyTheme(theme);
  storeTheme(theme);
}

export function toggleTheme(): Theme {
  const next =
    document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  setTheme(next);
  return next;
}

/* ============================================================
 * 镜面高光：指针位置驱动的高光中心
 * ============================================================ */

let specularBound = false;

/**
 * 高光跟随用 rAF 节流：pointermove 的触发频率远高于刷新率，
 * 而每次都要读一次 getBoundingClientRect（强制布局），不节流会拖慢滚动。
 */
export function initSpecular(): void {
  if (specularBound) return;
  specularBound = true;

  let pending: { el: HTMLElement; x: number; y: number } | null = null;
  let frame = 0;

  const flush = () => {
    frame = 0;
    if (!pending) return;
    const { el, x, y } = pending;
    pending = null;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    el.style.setProperty(
      '--mx',
      (((x - rect.left) / rect.width) * 100).toFixed(1) + '%',
    );
    el.style.setProperty(
      '--my',
      (((y - rect.top) / rect.height) * 100).toFixed(1) + '%',
    );
  };

  document.addEventListener(
    'pointermove',
    (event) => {
      const target = event.target as Element | null;
      const el = target?.closest?.('.glass[data-lg-specular]') as HTMLElement | null;
      if (!el) return;
      pending = { el, x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(flush);
    },
    { passive: true },
  );
}

/* ============================================================
 * 真折射（透镜）档
 * ============================================================ */

const NS = 'http://www.w3.org/2000/svg';

/** 探测引擎是否支持 backdrop-filter: url() */
export function lensSupported(): boolean {
  try {
    const el = document.createElement('div');
    el.style.backdropFilter = 'url("#lg-probe")';
    return !!(
      el.style.backdropFilter && el.style.backdropFilter !== 'none'
    );
  } catch {
    return false;
  }
}

/**
 * 生成边缘径向位移贴图。
 *
 * 关键：R/G 通道在边缘 > 128 表示「向内采样」——边缘内容被放大，
 * 这才是 iOS 的凸透镜观感；向外采样会变成缩小镜，观感是错的。
 */
function makeMap(w: number, h: number, radius: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const bx = w / 2;
  const by = h / 2;
  const r = Math.min(radius, bx, by);
  const thick = Math.max(8, Math.min(w, h) * LENS.edge);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x - bx;
      const py = y - by;
      const qx = Math.abs(px) - bx + r;
      const qy = Math.abs(py) - by + r;
      const sd =
        Math.min(Math.max(qx, qy), 0) +
        Math.sqrt(
          Math.max(qx, 0) * Math.max(qx, 0) + Math.max(qy, 0) * Math.max(qy, 0),
        ) -
        r;
      let t = 1 - -sd / thick;
      t = Math.max(0, Math.min(1, t));
      t = t * t * (3 - 2 * t);
      t *= Math.max(0, Math.min(1, -sd / 2));
      const fx = bx > 0 ? px / bx : 0;
      const fy = by > 0 ? py / by : 0;
      const R = Math.round(128 - fx * t * LENS.k);
      const G = Math.round(128 - fy * t * LENS.k);
      const i = (y * w + x) * 4;
      data[i] = R < 0 ? 0 : R > 255 ? 255 : R;
      data[i + 1] = G < 0 ? 0 : G > 255 ? 255 : G;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL();
}

function svgEl(name: string, attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(NS, name);
  for (const key in attrs) node.setAttribute(key, attrs[key] ?? '');
  return node;
}

let lensHost: SVGSVGElement | null = null;
let lensObserver: ResizeObserver | null = null;
let lensOn = false;
let lensCounter = 0;

function glassElements(): HTMLElement[] {
  return Array.prototype.slice.call(
    document.querySelectorAll('.glass'),
  ) as HTMLElement[];
}

/**
 * 为单个玻璃元素构建透镜滤镜。
 *
 * 通过写元素的 --lg-lens-f 变量注入，伪元素用 var() 接收——
 * JS 全程不碰伪元素，这是模板里验证过的唯一稳定接法。
 */
function buildLens(target: HTMLElement): void {
  const w = Math.max(4, Math.round(target.offsetWidth));
  const h = Math.max(4, Math.round(target.offsetHeight));
  if (w < 12 || h < 12) return;

  const scale = Math.min(1, LENS.mapMax / Math.max(w, h));
  const mw = Math.max(8, Math.round(w * scale));
  const mh = Math.max(8, Math.round(h * scale));
  const radius = parseFloat(getComputedStyle(target).borderTopLeftRadius) || 20;
  const href = makeMap(mw, mh, radius * scale);
  if (!href) return;

  if (!lensHost) {
    lensHost = document.createElementNS(NS, 'svg') as SVGSVGElement;
    lensHost.setAttribute('width', '0');
    lensHost.setAttribute('height', '0');
    lensHost.setAttribute('style', 'position:absolute;pointer-events:none');
    document.body.appendChild(lensHost);
  }

  const id = `lg-lens-${lensCounter++}`;
  const old = document.getElementById(id);
  if (old?.parentNode) old.parentNode.removeChild(old);

  const sR = LENS.scale * (1 + LENS.chroma);
  const sG = LENS.scale;
  const sB = LENS.scale * (1 - LENS.chroma);

  const filter = svgEl('filter', {
    id,
    x: '-25%',
    y: '-25%',
    width: '150%',
    height: '150%',
    'color-interpolation-filters': 'sRGB',
  });

  const image = svgEl('feImage', {
    href,
    x: '0',
    y: '0',
    width: String(mw),
    height: String(mh),
    preserveAspectRatio: 'none',
    result: 'map',
  });
  // Safari 只认 xlink:href
  image.setAttributeNS(
    'http://www.w3.org/1999/xlink',
    'xlink:href',
    href,
  );
  filter.appendChild(image);

  filter.appendChild(
    svgEl('feGaussianBlur', {
      in: 'SourceGraphic',
      stdDeviation: String(LENS.centerBlur),
      result: 'blurred',
    }),
  );

  const channels: [string, number, string][] = [
    ['R', sR, 'dR'],
    ['G', sG, 'dG'],
    ['B', sB, 'dB'],
  ];
  for (const [, amount, result] of channels) {
    filter.appendChild(
      svgEl('feDisplacementMap', {
        in: 'blurred',
        in2: 'map',
        scale: String(amount),
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result,
      }),
    );
  }

  // 三通道各自只保留自己那一路，再 screen 合成，才有彩虹边
  const keep: Record<string, string> = {
    R: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0 0',
    G: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0 0',
    B: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0 0',
  };
  for (const [channel, , result] of channels) {
    filter.appendChild(
      svgEl('feColorMatrix', {
        in: result,
        type: 'matrix',
        values: keep[channel] ?? '',
        result: `${channel.toLowerCase()}Only`,
      }),
    );
  }

  filter.appendChild(
    svgEl('feBlend', { in: 'rOnly', in2: 'gOnly', mode: 'screen', result: 'rg' }),
  );
  filter.appendChild(
    svgEl('feBlend', { in: 'rg', in2: 'bOnly', mode: 'screen', result: 'rgb' }),
  );
  filter.appendChild(
    svgEl('feComposite', {
      in: 'rgb',
      in2: 'SourceGraphic',
      operator: 'in',
    }),
  );

  lensHost.appendChild(filter);
  target.style.setProperty('--lg-lens-f', `url(#${id})`);
}

function clearLens(target: HTMLElement): void {
  target.style.removeProperty('--lg-lens-f');
}

export function enableLens(): void {
  if (lensOn || !lensSupported()) return;
  lensOn = true;
  document.documentElement.dataset.lens = 'on';

  glassElements().forEach((el) => {
    el.classList.add('lens-on');
    buildLens(el);
  });

  if ('ResizeObserver' in window) {
    lensObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (el.classList.contains('lens-on')) buildLens(el);
      }
    });
    glassElements().forEach((el) => lensObserver?.observe(el));
  }
}

export function disableLens(): void {
  if (!lensOn) return;
  lensOn = false;
  delete document.documentElement.dataset.lens;

  lensObserver?.disconnect();
  lensObserver = null;

  glassElements().forEach((el) => {
    el.classList.remove('lens-on');
    clearLens(el);
  });
}

export function isLensOn(): boolean {
  return lensOn;
}
