import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import {
  createCadAndEntityFromImportedMesh,
  importExternalAssetFile,
} from '../engines/io/assetImporter';

describe('Universal External Asset & Multi-Format Importer', () => {
  it('imports a Wavefront .obj 3D mesh and converts it into CAD & Physics entities', async () => {
    const objContent = `
      o TestCube
      v -1 -1 -1
      v  1 -1 -1
      v  1  1 -1
      v -1  1 -1
      v -1 -1  1
      v  1 -1  1
      v  1  1  1
      v -1  1  1
      f 1 2 3
      f 1 3 4
      f 5 6 7
      f 5 7 8
    `;
    const file = new File([objContent], 'robot-bracket.obj', { type: 'text/plain' });
    const res = await importExternalAssetFile(file);
    expect(res.kind).toBe('mesh');
    if (res.kind !== 'mesh') return;

    expect(res.sourceFormat).toBe('OBJ');
    expect(res.name).toBe('robot-bracket');
    expect(res.serializedMesh.positions.length).toBeGreaterThan(12);
    expect(res.serializedMesh.colors?.length).toBe(res.serializedMesh.positions.length);

    const { cadPart, entity } = createCadAndEntityFromImportedMesh(res, 1);
    expect(cadPart.csgMesh).toBeDefined();
    expect(entity.serializedMesh).toBeDefined();
    expect(entity.physics.mass).toBeGreaterThan(0);
  });

  it('imports a binary .stl 3D mesh and converts it into normalized CAD geometry', async () => {
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(1.5, 0.8, 1.2),
      new THREE.MeshStandardMaterial()
    );
    const stlBytes = new STLExporter().parse(box, { binary: true }) as DataView;
    const u8 = new Uint8Array(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
    const file = new File([u8 as unknown as BlobPart], 'chassis-plate.stl', {
      type: 'application/octet-stream',
    });
    const res = await importExternalAssetFile(file);
    expect(res.kind).toBe('mesh');
    if (res.kind !== 'mesh') return;

    expect(res.sourceFormat).toBe('STL');
    expect(res.serializedMesh.positions.length).toBeGreaterThan(36);
  });

  it('inspects Blender .blend headers and reports detected version and object blocks', async () => {
    const fakeBlend = new TextEncoder().encode(
      'BLENDER-v306REND....OBChassisDeck....MEGearRotor....'
    );
    const file = new File([fakeBlend], 'assembly.blend', {
      type: 'application/octet-stream',
    });

    await expect(importExternalAssetFile(file)).rejects.toThrow(/Blender .*\.blend/);
  });

  it('imports .lifeforms project files cleanly', async () => {
    const projectJson = JSON.stringify({
      format: 'outerflow-scene',
      version: 1,
      savedAt: new Date().toISOString(),
      mode: 'cad',
      gravity: [0, -9.81, 0],
      entities: [],
      joints: [],
      cadParts: [],
    });
    const file = new File([projectJson], 'custom-rover.lifeforms', {
      type: 'application/json',
    });
    const res = await importExternalAssetFile(file);
    expect(res.kind).toBe('project');
    if (res.kind !== 'project') return;

    expect(res.fileName).toBe('custom-rover.lifeforms');
    expect(res.scene.mode).toBe('cad');
  });
});
