import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { SVGLoader } from 'three/examples/jsm/loaders/SVGLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {
  CadPartConfig,
  OuterflowSceneFile,
  SerializedMeshData,
  StudioEntity,
} from '../../types/studio';
import { serializeBufferGeometry } from '../cad/parametricGenerators';
import { syncEntityPhysicalMass } from '../project/parameterAndTemplateEngine';
import { importProjectFromZip, parseSceneJSON } from './exporters';

export type ImportedAssetResult =
  | {
      kind: 'mesh';
      name: string;
      sourceFormat: string;
      serializedMesh: SerializedMeshData;
      size: [number, number, number];
      defaultColor: string;
      notes?: string;
    }
  | {
      kind: 'project';
      fileName: string;
      scene: OuterflowSceneFile;
    };

export const SUPPORTED_IMPORT_EXTENSIONS =
  '.glb,.gltf,.obj,.stl,.ply,.fbx,.dae,.svg,.png,.jpg,.jpeg,.webp,.blend,.lifeforms,.json,.zip';

/**
 * Normalizes any THREE.Object3D hierarchy (from GLB, OBJ, FBX, DAE) into a single
 * centered, unit-scaled, vertex-colored BufferGeometry compatible with Outerflow's
 * CAD, Physics, and Export pipelines.
 */
function object3DToNormalizedGeometry(
  root: THREE.Object3D,
  fallbackColor = '#94a3b8'
): { geometry: THREE.BufferGeometry; size: [number, number, number]; color: string } {
  root.updateMatrixWorld(true);
  const geometries: THREE.BufferGeometry[] = [];
  let firstHex = fallbackColor;
  let capturedColor = false;

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;

    const geom = mesh.geometry.clone();
    geom.applyMatrix4(mesh.matrixWorld);

    // Ensure non-indexed for safe merging across mixed primitives
    const nonIdx = geom.index ? geom.toNonIndexed() : geom;
    if (!nonIdx.getAttribute('normal')) {
      nonIdx.computeVertexNormals();
    }

    // Bake material color into vertex colors if vertex colors are absent
    if (!nonIdx.getAttribute('color')) {
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const matColor =
        mat && 'color' in mat && (mat as THREE.MeshStandardMaterial).color instanceof THREE.Color
          ? (mat as THREE.MeshStandardMaterial).color
          : new THREE.Color(fallbackColor);

      if (!capturedColor) {
        firstHex = `#${matColor.getHexString()}`;
        capturedColor = true;
      }

      const posCount = nonIdx.getAttribute('position').count;
      const colors = new Float32Array(posCount * 3);
      for (let i = 0; i < posCount; i++) {
        colors[i * 3] = matColor.r;
        colors[i * 3 + 1] = matColor.g;
        colors[i * 3 + 2] = matColor.b;
      }
      nonIdx.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }

    // Strip uv/tangent/etc. so mergeGeometries never fails on mismatched attributes
    for (const attrName of Object.keys(nonIdx.attributes)) {
      if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'color') {
        nonIdx.deleteAttribute(attrName);
      }
    }

    geometries.push(nonIdx);
  });

  if (geometries.length === 0) {
    throw new Error('No renderable 3D mesh geometry was found in this file.');
  }

  const merged =
    geometries.length === 1 ? geometries[0] : mergeGeometries(geometries, false);
  if (!merged) {
    throw new Error('Failed to merge imported 3D sub-meshes.');
  }

  return normalizeBufferGeometry(merged, firstHex);
}

export function normalizeBufferGeometry(
  geom: THREE.BufferGeometry,
  defaultColor = '#94a3b8'
): { geometry: THREE.BufferGeometry; size: [number, number, number]; color: string } {
  const g = geom.clone();
  if (!g.getAttribute('normal')) {
    g.computeVertexNormals();
  }
  g.computeBoundingBox();
  const box = g.boundingBox ?? new THREE.Box3();
  const center = new THREE.Vector3();
  const rawSize = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(rawSize);

  g.translate(-center.x, -center.y, -center.z);

  const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z, 1e-4);
  // Keep imported assets within a practical 0.4m – 3.5m studio scale
  let scaleFactor = 1;
  if (maxDim > 4.0 || maxDim < 0.25) {
    scaleFactor = 2.0 / maxDim;
    g.scale(scaleFactor, scaleFactor, scaleFactor);
  }

  const finalSize: [number, number, number] = [
    Math.max(0.08, rawSize.x * scaleFactor),
    Math.max(0.08, rawSize.y * scaleFactor),
    Math.max(0.08, rawSize.z * scaleFactor),
  ];

  return { geometry: g, size: finalSize, color: defaultColor };
}

/**
 * Converts a PNG/JPG/WebP image into a 3D vertex-colored plate/relief mesh
 * using an HTML5 Canvas pixel sampler so it renders with full RGB colors in
 * CAD, Physics, and all 3D exports (.glb / .obj / .lifeforms / .zip).
 */
export async function imageFileTo3DGeometry(
  file: File,
  opts?: { widthMeters?: number; reliefDepth?: number; maxGrid?: number }
): Promise<{ geometry: THREE.BufferGeometry; size: [number, number, number]; color: string }> {
  const bitmap = await createImageBitmap(file);
  const maxGrid = opts?.maxGrid ?? 84;
  const aspect = bitmap.width / Math.max(1, bitmap.height);
  const cols = aspect >= 1 ? maxGrid : Math.max(12, Math.round(maxGrid * aspect));
  const rows = aspect >= 1 ? Math.max(12, Math.round(maxGrid / aspect)) : maxGrid;

  const canvas = document.createElement('canvas');
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Could not initialize 2D canvas to sample imported image.');
  }
  ctx.drawImage(bitmap, 0, 0, cols, rows);
  bitmap.close();

  const imgData = ctx.getImageData(0, 0, cols, rows).data;

  const widthM = opts?.widthMeters ?? 2.2;
  const heightM = widthM / Math.max(0.2, aspect);
  const relief = opts?.reliefDepth ?? 0.08;

  const geom = new THREE.BoxGeometry(widthM, heightM, 0.06, cols - 1, rows - 1, 1);
  const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);

  for (let i = 0; i < posAttr.count; i++) {
    const vx = posAttr.getX(i);
    const vy = posAttr.getY(i);
    const vz = posAttr.getZ(i);

    const u = Math.max(0, Math.min(1, vx / widthM + 0.5));
    const v = Math.max(0, Math.min(1, 0.5 - vy / heightM));
    const px = Math.min(cols - 1, Math.floor(u * (cols - 1)));
    const py = Math.min(rows - 1, Math.floor(v * (rows - 1)));
    const idx = (py * cols + px) * 4;

    const r = imgData[idx] / 255;
    const g = imgData[idx + 1] / 255;
    const b = imgData[idx + 2] / 255;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;

    if (vz > 0) {
      posAttr.setZ(i, vz + lum * relief);
    }

    colors[i * 3] = r;
    colors[i * 3 + 1] = g;
    colors[i * 3 + 2] = b;
  }

  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();

  return {
    geometry: geom,
    size: [widthM, heightM, 0.06 + relief],
    color: '#ffffff',
  };
}

/**
 * Inspects a Blender (.blend) binary file (supporting uncompressed & gzip-compressed headers)
 * to report its Blender version and embedded Object/Mesh names.
 */
async function inspectBlendFile(buffer: ArrayBuffer): Promise<{
  blenderVersion: string;
  objectNames: string[];
}> {
  let bytes = new Uint8Array(buffer);

  // Decompress gzip if magic bytes 0x1F 0x8B
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const decompressed = await new Response(stream).arrayBuffer();
    bytes = new Uint8Array(decompressed);
  }

  const asciiHeader = new TextDecoder('ascii').decode(bytes.slice(0, 12));
  if (!asciiHeader.startsWith('BLENDER')) {
    throw new Error(
      'This .blend file uses Zstandard (zstd) or an unrecognized compression header. In Blender, use File → Export → glTF 2.0 (.glb) or .obj/.fbx/.stl to load full 3D meshes directly into Outerflow.'
    );
  }

  const blenderVersion = asciiHeader.slice(7, 12).replace(/[^0-9v.-]/g, '');
  const objectNames: string[] = [];
  // Scan ASCII ID names prefixed with OB / ME in the DNA stream (best-effort)
  const sampleText = new TextDecoder('latin1').decode(bytes.slice(0, Math.min(bytes.length, 400_000)));
  const idMatches = sampleText.match(/\b(?:OB|ME)([A-Za-z0-9_.-]{2,30})/g) ?? [];
  for (const m of idMatches) {
    const clean = m.slice(2);
    if (!objectNames.includes(clean)) objectNames.push(clean);
    if (objectNames.length >= 12) break;
  }

  return { blenderVersion, objectNames };
}

/**
 * Universal multi-format asset & project importer supporting:
 *  - 3D Models: .glb, .gltf, .obj, .stl, .ply, .fbx, .dae
 *  - 2D Vector CAD: .svg (extruded to 3D)
 *  - Images: .png, .jpg, .jpeg, .webp (converted to 3D vertex-colored relief plates)
 *  - Projects & Archives: .lifeforms, .json, .zip
 *  - Blender .blend inspector
 */
export async function importExternalAssetFile(file: File): Promise<ImportedAssetResult> {
  const lower = file.name.toLowerCase();
  const baseName = file.name.replace(/\.[^.]+$/, '') || 'Imported Asset';

  // 1. Project & Archive formats
  if (lower.endsWith('.zip')) {
    const { scene, fileName } = await importProjectFromZip(file);
    return { kind: 'project', fileName, scene };
  }
  if (lower.endsWith('.lifeforms') || lower.endsWith('.json')) {
    const text = await file.text();
    const scene = parseSceneJSON(text);
    return { kind: 'project', fileName: file.name, scene };
  }

  // 2. Blender .blend diagnostic
  if (lower.endsWith('.blend')) {
    const buf = await file.arrayBuffer();
    const info = await inspectBlendFile(buf);
    const objs =
      info.objectNames.length > 0
        ? ` Found blocks: ${info.objectNames.join(', ')}.`
        : '';
    throw new Error(
      `Detected Blender ${info.blenderVersion} .blend file.${objs} Native .blend SDNA memory dumps require Blender to export to .glb, .fbx, .obj, or .stl (File → Export → glTF 2.0 .glb) for full 3D mesh import.`
    );
  }

  // 3. Images -> 3D Vertex-Colored Relief Plate
  if (/\.(png|jpe?g|webp)$/i.test(lower)) {
    const { geometry, size, color } = await imageFileTo3DGeometry(file);
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: lower.split('.').pop()?.toUpperCase() || 'IMAGE',
      serializedMesh,
      size,
      defaultColor: color,
      notes: 'Converted image into a 3D vertex-colored relief plate.',
    };
  }

  // 4. SVG -> Extruded 3D Vector Geometry
  if (lower.endsWith('.svg')) {
    const svgText = await file.text();
    const loader = new SVGLoader();
    const data = loader.parse(svgText);
    const geoms: THREE.BufferGeometry[] = [];
    for (const path of data.paths) {
      const shapes = SVGLoader.createShapes(path);
      const col = path.color ? `#${path.color.getHexString()}` : '#38bdf8';
      const c = new THREE.Color(col);
      for (const shape of shapes) {
        const g = new THREE.ExtrudeGeometry(shape, {
          depth: 12,
          bevelEnabled: true,
          bevelThickness: 1.5,
          bevelSize: 1.0,
          bevelSegments: 2,
        });
        const nonIdx = g.index ? g.toNonIndexed() : g;
        nonIdx.computeVertexNormals();
        const cnt = nonIdx.getAttribute('position').count;
        const colors = new Float32Array(cnt * 3);
        for (let i = 0; i < cnt; i++) {
          colors[i * 3] = c.r;
          colors[i * 3 + 1] = c.g;
          colors[i * 3 + 2] = c.b;
        }
        nonIdx.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        for (const attr of Object.keys(nonIdx.attributes)) {
          if (attr !== 'position' && attr !== 'normal' && attr !== 'color') {
            nonIdx.deleteAttribute(attr);
          }
        }
        geoms.push(nonIdx);
      }
    }
    if (geoms.length === 0) {
      throw new Error('No closed vector paths found in SVG file.');
    }
    const merged = geoms.length === 1 ? geoms[0] : mergeGeometries(geoms, false);
    if (!merged) throw new Error('Failed to merge extruded SVG paths.');
    merged.rotateX(Math.PI);
    const { geometry, size, color } = normalizeBufferGeometry(merged, '#38bdf8');
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'SVG',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  // 5. 3D Mesh & Scene Loaders
  const buffer = await file.arrayBuffer();

  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
    const loader = new GLTFLoader();
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      loader.parse(buffer, '', resolve, reject);
    });
    const { geometry, size, color } = object3DToNormalizedGeometry(gltf.scene);
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'glTF/GLB',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  if (lower.endsWith('.obj')) {
    const text = new TextDecoder().decode(buffer);
    const obj = new OBJLoader().parse(text);
    const { geometry, size, color } = object3DToNormalizedGeometry(obj);
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'OBJ',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  if (lower.endsWith('.stl')) {
    const raw = new STLLoader().parse(buffer);
    const { geometry, size, color } = normalizeBufferGeometry(raw, '#38bdf8');
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'STL',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  if (lower.endsWith('.ply')) {
    const raw = new PLYLoader().parse(buffer);
    const { geometry, size, color } = normalizeBufferGeometry(raw, '#22d3ee');
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'PLY',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  if (lower.endsWith('.fbx')) {
    const fbx = new FBXLoader().parse(buffer, '');
    const { geometry, size, color } = object3DToNormalizedGeometry(fbx);
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'FBX',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  if (lower.endsWith('.dae')) {
    const text = new TextDecoder().decode(buffer);
    const dae = new ColladaLoader().parse(text, '');
    const { geometry, size, color } = object3DToNormalizedGeometry(dae.scene);
    const serializedMesh = serializeBufferGeometry(geometry);
    geometry.dispose();
    return {
      kind: 'mesh',
      name: baseName,
      sourceFormat: 'Collada DAE',
      serializedMesh,
      size,
      defaultColor: color,
    };
  }

  throw new Error(
    `Unsupported file extension for "${file.name}". Supported: ${SUPPORTED_IMPORT_EXTENSIONS}`
  );
}

/**
 * Helper to turn an imported mesh into both a CAD part and a Physics rigid body.
 */
export function createCadAndEntityFromImportedMesh(
  asset: Extract<ImportedAssetResult, { kind: 'mesh' }>,
  index: number
): { cadPart: CadPartConfig; entity: StudioEntity } {
  const idBase = `imported-${Date.now()}-${index}`;
  const [w, h, d] = asset.size;

  const cadPart: CadPartConfig = {
    id: `${idBase}-cad`,
    name: asset.name,
    kind: 'box',
    position: [0, Math.max(0.5, h * 0.5), 0],
    rotation: [0, 0, 0],
    color: asset.defaultColor,
    visible: true,
    locked: false,
    width: w,
    height: h,
    depth: d,
    outerRadius: Math.max(w, d) * 0.5,
    innerRadius: 0.2,
    bevel: 0.02,
    segments: 24,
    teeth: 16,
    holeRadius: 0.2,
    sides: 6,
    latheCurve: 'nozzle',
    csgMesh: asset.serializedMesh,
  };

  const entity = syncEntityPhysicalMass({
    id: `${idBase}-phys`,
    name: asset.name,
    category: 'cad',
    cadLinkId: cadPart.id,
    shape: 'custom',
    bodyType: 'dynamic',
    position: [0, Math.max(1.2, h * 0.5 + 0.5), 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    size: { width: w, height: h, depth: d, radius: Math.max(w, d) * 0.5 },
    color: asset.defaultColor,
    metalness: 0.3,
    roughness: 0.4,
    opacity: 1,
    visible: true,
    density: 1200,
    materialPreset: 'plastic',
    serializedMesh: asset.serializedMesh,
    physics: {
      mass: 2.0,
      friction: 0.5,
      restitution: 0.3,
      linearDamping: 0.02,
      angularDamping: 0.04,
      initialVelocity: [0, 0, 0],
      colliderKind: 'convexHull',
    },
  });

  return { cadPart, entity };
}
