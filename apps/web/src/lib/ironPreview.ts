/**
 * 熨烫效果 3D 预览。
 *
 * 每一颗拼豆都是一颗带中心孔的圆片，熨烫后相邻豆子熔在一起，
 * 表面形成浅浅的 V 形接缝。用 InstancedMesh 把整张图纸的豆子合并成少量
 * draw call（豆子本体 + 孔底阴影 + 豆间接缝），拖动旋转时才能保持流畅。
 *
 * 预览只展示内容区：与边缘连通的近白色背景色号会被自动忽略。
 */
import type { PaletteColor } from '@aipindou/registry';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/** 一颗豆占一个网格单位，边长就是 1 */
const PITCH = 1;

/** 熨烫后单颗豆（圆片）的外轮廓半径，略大于半格让相邻豆子熔接贴合 */
const BEAD_RADIUS = 0.52;
const OUTER_SEGMENTS = 16;
/** 顶部与底部倒角的水平/垂直尺寸，形成圆润的熔边 */
const BEVEL_SIZE = 0.032;
const BEVEL_THICKNESS = 0.05;
/** 挤出中段厚度：加上两端倒角，总厚度约 0.52 格 */
const EXTRUDE_DEPTH = 0.42;
/** 中心孔半径与分段数 */
const HOLE_RADIUS = 0.185;
const HOLE_SEGMENTS = 12;
/** 正面最外侧的 z 坐标（几何体已居中） */
const FRONT_Z = EXTRUDE_DEPTH / 2 + BEVEL_THICKNESS;
/** 孔底阴影片放在孔洞中段靠前，既能暗成干净的圆孔又保留一点内壁层次 */
const CAP_Z = FRONT_Z - 0.075;
/** 四颗圆豆交界处的接缝填充片，半径需盖住四圆间的菱形缝隙 */
const SEAM_RADIUS = 0.32;
const SEAM_SEGMENTS = 12;
const SEAM_Z = 0.06;
/** 孔洞与接缝的压暗系数，模拟凹槽遮光 */
const HOLE_SHADE = 0.34;
const SEAM_SHADE = 0.42;

export type PreviewView = 'angled' | 'front' | 'side';

interface ViewAngles {
  azimuth: number;
  elevation: number;
}

const VIEW_ANGLES: Record<PreviewView, ViewAngles> = {
  angled: { azimuth: -0.26, elevation: 0.14 },
  front: { azimuth: 0, elevation: 0 },
  side: { azimuth: -1.05, elevation: 0.08 },
};

const BACKGROUND_COLOR = 0xfffdf8;

function createBeadGeometry(): THREE.ExtrudeGeometry {
  // ExtrudeGeometry 的倒角会向外扩一圈：轮廓先收进 bevelSize，
  // 顶部留出浅槽、中段刚好铺满 1 格，相邻圆豆熔接成一体
  const outerRadius = BEAD_RADIUS - BEVEL_SIZE;
  const outerPoints: THREE.Vector2[] = [];
  for (let i = 0; i < OUTER_SEGMENTS; i++) {
    const angle = (i / OUTER_SEGMENTS) * Math.PI * 2;
    outerPoints.push(
      new THREE.Vector2(Math.cos(angle) * outerRadius, Math.sin(angle) * outerRadius),
    );
  }
  const shape = new THREE.Shape(outerPoints);

  // 孔洞轮廓顺时针绕向，与外形相反。直接传点集，避免 Path 默认从 (0,0) 拉出多余线段
  const holePoints: THREE.Vector2[] = [];
  for (let i = 0; i < HOLE_SEGMENTS; i++) {
    const angle = -(i / HOLE_SEGMENTS) * Math.PI * 2;
    holePoints.push(
      new THREE.Vector2(Math.cos(angle) * HOLE_RADIUS, Math.sin(angle) * HOLE_RADIUS),
    );
  }
  shape.holes.push(new THREE.Path(holePoints));

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: EXTRUDE_DEPTH,
    bevelEnabled: true,
    bevelThickness: BEVEL_THICKNESS,
    bevelSize: BEVEL_SIZE,
    bevelSegments: 2,
    curveSegments: 1,
    steps: 1,
  });
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (box) {
    geometry.translate(0, 0, -(box.min.z + box.max.z) / 2);
  }
  return geometry;
}

function createNoiseTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  if (!ctx) return texture;

  const image = ctx.createImageData(size, size);
  // 固定种子的细颗粒噪声，模拟熨烫后塑料表面的细微磨砂质感
  let seed = 20260815;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  for (let i = 0; i < image.data.length; i += 4) {
    const value = 116 + Math.round(random() * 24);
    image.data[i] = value;
    image.data[i + 1] = value;
    image.data[i + 2] = value;
    image.data[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);

  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1.4, 1.4);
  texture.needsUpdate = true;
  return texture;
}

export interface IronPreviewPattern {
  grid: Uint16Array;
  cols: number;
  rows: number;
  colors: PaletteColor[];
}

interface PatternBounds {
  minCol: number;
  maxCol: number;
  minRow: number;
  maxRow: number;
  count: number;
}

/** 判断色号是否接近白色（浅灰、米白、奶白等），用于识别白色背景 */
function isNearWhite(hex: string): boolean {
  const cleaned = hex.replace('#', '');
  const full =
    cleaned.length === 3
      ? cleaned
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : cleaned;
  if (full.length !== 6) return false;
  const value = Number.parseInt(full, 16);
  if (Number.isNaN(value)) return false;
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return min >= 215 && max - min <= 40;
}

interface PatternAnalysis extends PatternBounds {
  /** 与图纸边缘连通的白色背景格，预览时不渲染 */
  hidden: Uint8Array;
}

/**
 * 分析图纸：找出属于内容区的豆子，并剔除与边缘连通的白色背景。
 *
 * 背景色号必须取自图纸边缘且是近白色，这样白色主体（如白兔）即使也是
 * 浅色、只要不是同一个背景色号，就不会被误删。
 */
function analyzePattern(pattern: IronPreviewPattern): PatternAnalysis {
  const { grid, cols, rows, colors } = pattern;
  const total = cols * rows;
  const hidden = new Uint8Array(total);

  // 边界上出现的近白色号才算背景候选；透明边界（有空格）说明背景已经是透明的
  const borderCounts = new Map<number, number>();
  let borderTotal = 0;
  let borderZero = 0;
  const collect = (col: number, row: number) => {
    borderTotal++;
    const value = grid[row * cols + col] ?? 0;
    if (value <= 0) {
      borderZero++;
      return;
    }
    const entry = colors[value - 1];
    if (entry && isNearWhite(entry.hex)) {
      borderCounts.set(value, (borderCounts.get(value) ?? 0) + 1);
    }
  };
  for (let col = 0; col < cols; col++) {
    collect(col, 0);
    if (rows > 1) collect(col, rows - 1);
  }
  for (let row = 1; row < rows - 1; row++) {
    collect(0, row);
    if (cols > 1) collect(cols - 1, row);
  }

  const backgroundValues = new Set<number>();
  if (borderZero / Math.max(1, borderTotal) <= 0.1) {
    const minCount = Math.max(2, Math.ceil(borderTotal * 0.05));
    for (const [value, count] of borderCounts) {
      if (count >= minCount) backgroundValues.add(value);
    }
  }

  if (backgroundValues.size > 0) {
    const queue: number[] = [];
    const isBackdrop = (value: number) => value === 0 || backgroundValues.has(value);
    const visit = (index: number) => {
      if (hidden[index]) return;
      if (!isBackdrop(grid[index] ?? 0)) return;
      hidden[index] = 1;
      queue.push(index);
    };
    for (let col = 0; col < cols; col++) {
      visit(col);
      if (rows > 1) visit((rows - 1) * cols + col);
    }
    for (let row = 1; row < rows - 1; row++) {
      visit(row * cols);
      if (cols > 1) visit(row * cols + cols - 1);
    }
    for (let head = 0; head < queue.length; head++) {
      const index = queue[head]!;
      const col = index % cols;
      const row = (index / cols) | 0;
      if (col > 0) visit(index - 1);
      if (col + 1 < cols) visit(index + 1);
      if (row > 0) visit(index - cols);
      if (row + 1 < rows) visit(index + cols);
    }
  }

  let minCol = cols;
  let maxCol = -1;
  let minRow = rows;
  let maxRow = -1;
  let count = 0;
  for (let row = 0; row < rows; row++) {
    const base = row * cols;
    for (let col = 0; col < cols; col++) {
      const index = base + col;
      if ((grid[index] ?? 0) <= 0 || hidden[index]) continue;
      count++;
      if (col < minCol) minCol = col;
      if (col > maxCol) maxCol = col;
      if (row < minRow) minRow = row;
      if (row > maxRow) maxRow = row;
    }
  }
  return { minCol, maxCol, minRow, maxRow, count, hidden };
}

/** 供弹窗判断是否还有可预览的内容豆子 */
export function hasVisibleBeads(pattern: IronPreviewPattern): boolean {
  return analyzePattern(pattern).count > 0;
}

export class IronPreviewScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private beadGeometry: THREE.ExtrudeGeometry;
  private capGeometry: THREE.CircleGeometry;
  private seamGeometry: THREE.CircleGeometry;
  private beadMaterial: THREE.MeshStandardMaterial;
  private capMaterial: THREE.MeshBasicMaterial;
  private seamMaterial: THREE.MeshBasicMaterial;
  private noiseTexture: THREE.CanvasTexture;
  private group: THREE.Group | null = null;
  private frame = 0;
  private target = new THREE.Vector3();
  /** 成品包围盒的最大边长，用于缩放范围限制 */
  private extent = 1;
  /** 外接球半径，用于按画布宽高比取景 */
  private radius = 1;
  private distance = 4;
  private fitDistance = 4;
  private aspect = 1;
  private disposed = false;

  constructor(
    canvas: HTMLCanvasElement,
    pattern: IronPreviewPattern,
  ) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(BACKGROUND_COLOR, 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 5000);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enablePan = false;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 0.9;
    this.controls.minPolarAngle = 0.12;
    this.controls.maxPolarAngle = Math.PI - 0.12;

    this.noiseTexture = createNoiseTexture();
    this.noiseTexture.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());

    this.beadGeometry = createBeadGeometry();
    this.capGeometry = new THREE.CircleGeometry(HOLE_RADIUS + 0.02, HOLE_SEGMENTS);
    this.seamGeometry = new THREE.CircleGeometry(SEAM_RADIUS, SEAM_SEGMENTS);
    this.beadMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.58,
      metalness: 0,
      bumpMap: this.noiseTexture,
      bumpScale: 0.012,
    });
    this.capMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.seamMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.setupLights();
    this.setPattern(pattern);
    this.start();
  }

  private setupLights() {
    this.scene.add(new THREE.HemisphereLight(0xfffaf2, 0x8f8880, 1.55));
    const key = new THREE.DirectionalLight(0xffffff, 2.15);
    key.position.set(-0.5, 0.85, 1.1);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.55);
    fill.position.set(0.9, -0.3, 0.65);
    this.scene.add(fill);
  }

  /** 用当前图纸重建全部豆子实例 */
  setPattern(pattern: IronPreviewPattern) {
    if (this.group) {
      this.scene.remove(this.group);
      this.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh) child.dispose();
      });
      this.group = null;
    }

    const bounds = analyzePattern(pattern);
    if (bounds.count === 0) return;

    const { grid, cols, rows, colors } = pattern;
    const hidden = bounds.hidden;
    const group = new THREE.Group();
    const beads = new THREE.InstancedMesh(this.beadGeometry, this.beadMaterial, bounds.count);
    const caps = new THREE.InstancedMesh(this.capGeometry, this.capMaterial, bounds.count);
    const seams = new THREE.InstancedMesh(this.seamGeometry, this.seamMaterial, bounds.count);
    beads.frustumCulled = false;
    caps.frustumCulled = false;
    seams.frustumCulled = false;

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    const capColor = new THREE.Color();
    const seamColor = new THREE.Color();
    const neighborColor = new THREE.Color();
    const centerX = (cols - 1) / 2;
    const centerRow = (rows - 1) / 2;
    const visible = (value: number, index: number) => value > 0 && !hidden[index];

    let index = 0;
    for (let row = 0; row < rows; row++) {
      const base = row * cols;
      for (let col = 0; col < cols; col++) {
        const cellIndex = base + col;
        const value = grid[cellIndex] ?? 0;
        if (!visible(value, cellIndex)) continue;
        const entry = colors[value - 1];
        const x = (col - centerX) * PITCH;
        const y = -(row - centerRow) * PITCH;

        dummy.position.set(x, y, 0);
        dummy.updateMatrix();
        beads.setMatrixAt(index, dummy.matrix);

        dummy.position.set(x, y, CAP_Z);
        dummy.updateMatrix();
        caps.setMatrixAt(index, dummy.matrix);

        color.set(entry?.hex ?? '#cccccc');
        beads.setColorAt(index, color);
        capColor.copy(color).multiplyScalar(HOLE_SHADE);
        caps.setColorAt(index, capColor);
        index++;
      }
    }

    // 圆豆之间四颗交界处会留下小孔，用深色接缝片填上，避免透出背景
    let seamIndex = 0;
    for (let row = 0; row < rows - 1; row++) {
      const base = row * cols;
      for (let col = 0; col < cols - 1; col++) {
        const i00 = base + col;
        const i10 = i00 + 1;
        const i01 = i00 + cols;
        const i11 = i01 + 1;
        const v00 = grid[i00] ?? 0;
        const v10 = grid[i10] ?? 0;
        const v01 = grid[i01] ?? 0;
        const v11 = grid[i11] ?? 0;
        if (
          !visible(v00, i00) ||
          !visible(v10, i10) ||
          !visible(v01, i01) ||
          !visible(v11, i11)
        ) {
          continue;
        }

        dummy.position.set(
          (col + 0.5 - centerX) * PITCH,
          -(row + 0.5 - centerRow) * PITCH,
          SEAM_Z,
        );
        dummy.updateMatrix();
        seams.setMatrixAt(seamIndex, dummy.matrix);

        seamColor.setRGB(0, 0, 0);
        for (const value of [v00, v10, v01, v11]) {
          neighborColor.set(colors[value - 1]?.hex ?? '#cccccc');
          seamColor.add(neighborColor);
        }
        seamColor.multiplyScalar(0.25 * SEAM_SHADE);
        seams.setColorAt(seamIndex, seamColor);
        seamIndex++;
      }
    }

    beads.count = index;
    caps.count = index;
    seams.count = seamIndex;
    beads.instanceMatrix.needsUpdate = true;
    caps.instanceMatrix.needsUpdate = true;
    seams.instanceMatrix.needsUpdate = true;
    if (beads.instanceColor) beads.instanceColor.needsUpdate = true;
    if (caps.instanceColor) caps.instanceColor.needsUpdate = true;
    if (seams.instanceColor) seams.instanceColor.needsUpdate = true;

    group.add(seams, beads, caps);
    this.scene.add(group);
    this.group = group;

    // 以实际有豆子的包围盒为取景中心，空白边缘不参与居中
    const width = (bounds.maxCol - bounds.minCol + 1) * PITCH;
    const height = (bounds.maxRow - bounds.minRow + 1) * PITCH;
    const thickness = EXTRUDE_DEPTH + BEVEL_THICKNESS * 2;
    this.target.set(
      ((bounds.minCol + bounds.maxCol) / 2 - centerX) * PITCH,
      -((bounds.minRow + bounds.maxRow) / 2 - centerRow) * PITCH,
      0,
    );
    this.extent = Math.max(width, height, thickness);
    // 用外接球半径取景：转动到侧面时近端不会因为透视被裁掉
    this.radius = 0.5 * Math.hypot(width, height, thickness);
    this.updateFitDistance();
    this.setView('angled');
  }

  /** 按当前宽高比计算把成品完整放进画面的相机距离 */
  private updateFitDistance() {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.2, this.aspect));
    const fitFov = Math.min(vFov, hFov);
    this.fitDistance = (this.radius * 0.93) / Math.tan(fitFov / 2);
    this.distance = this.fitDistance;
    this.controls.minDistance = Math.max(1.5, this.extent * 0.12);
    this.controls.maxDistance = this.fitDistance * 4;
  }

  private applyView(angles: ViewAngles) {
    const cosElevation = Math.cos(angles.elevation);
    this.camera.position.set(
      this.target.x + Math.sin(angles.azimuth) * cosElevation * this.distance,
      this.target.y + Math.sin(angles.elevation) * this.distance,
      this.target.z + Math.cos(angles.azimuth) * cosElevation * this.distance,
    );
    this.camera.near = Math.max(0.1, this.distance * 0.01);
    this.camera.far = this.distance * 10 + 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.target);
    this.controls.update();
  }

  setView(view: PreviewView) {
    this.applyView(VIEW_ANGLES[view]);
  }

  /** 回到预设斜视角并按当前画布重新取景 */
  resetView() {
    this.updateFitDistance();
    this.setView('angled');
  }

  resize(width: number, height: number) {
    if (this.disposed || width <= 0 || height <= 0) return;
    this.aspect = width / height;
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    // 保持用户当前的旋转方向与相对缩放比例，只按新宽高比修正取景距离
    const zoomRatio = this.distance / this.fitDistance;
    this.updateFitDistance();
    this.distance = this.fitDistance * zoomRatio;
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    this.camera.position.copy(this.controls.target).addScaledVector(direction, this.distance);
    this.controls.update();
  }

  private start() {
    const tick = () => {
      if (this.disposed) return;
      this.frame = requestAnimationFrame(tick);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    this.frame = requestAnimationFrame(tick);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.controls.dispose();
    if (this.group) {
      this.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh) child.dispose();
      });
    }
    this.beadGeometry.dispose();
    this.capGeometry.dispose();
    this.seamGeometry.dispose();
    this.beadMaterial.dispose();
    this.capMaterial.dispose();
    this.seamMaterial.dispose();
    this.noiseTexture.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
