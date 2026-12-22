import React, { useEffect, useMemo, useRef, useState } from "react";
import { ThreeCanvas } from "@remotion/three";
import { useThree } from "@react-three/fiber";
import { continueRender, delayRender, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  buildAutoRig,
  type ActionName,
  type AutoRigInstance,
  type ModelRigConfig,
} from "../rig/autoRig";
import {
  applyMaterialPreset,
  type MaterialPresetId,
  type PartMaterialOverridesMap,
} from "../materials/presets";
import { createTheatreCameraRig } from "../camera/theatreRig";

export interface Scene3DStageProps {
  preset: MaterialPresetId;
  action: ActionName;
  skeletonVisible?: boolean;
  /** Optional dynamic GLB URL (used by SaaS video renderer for per-job models) */
  modelUrl?: string;
  /** Optional dynamic Rig JSON URL (used by SaaS video renderer for per-job joints) */
  rigUrl?: string;
  /** Optional per-part material overrides URL or inline map */
  materialsUrl?: string;
  partMaterials?: PartMaterialOverridesMap;
  /** Optional static camera override (used for covers); when omitted, Theatre.js timeline drives camera */
  staticCamera?: {
    position: [number, number, number];
    lookAt: [number, number, number];
    fov?: number;
  };
  /** Optional horizontal offset for the character so editorial text on the left has breathing room */
  modelOffsetX?: number;
  /** Optional fixed animation time in seconds (used for cover stills) */
  fixedTimeSec?: number;
}

interface LoadedAssets {
  rig: AutoRigInstance;
  theatreState?: Record<string, unknown>;
  partMaterials?: PartMaterialOverridesMap;
}

const StageContent: React.FC<Scene3DStageProps> = ({
  preset,
  action,
  skeletonVisible = false,
  modelUrl,
  rigUrl,
  materialsUrl,
  partMaterials,
  staticCamera,
  modelOffsetX = 0,
  fixedTimeSec,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { camera } = useThree();
  const [assets, setAssets] = useState<LoadedAssets | null>(null);
  const handleRef = useRef<number | null>(null);
  const appliedPresetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const handle = delayRender("Loading Sculta GLB, Rig JSON & Theatre state");
    handleRef.current = handle;

    let cancelled = false;
    const loader = new GLTFLoader();
    const resolvedModelUrl = modelUrl || staticFile("model-sculta.glb");
    const resolvedRigUrl = rigUrl || staticFile("model-rig.json");

    Promise.all([
      loader.loadAsync(resolvedModelUrl),
      fetch(resolvedRigUrl)
        .then((r) => (r.ok ? (r.json() as Promise<ModelRigConfig>) : null))
        .catch(() => null),
      fetch(staticFile("theatre-state.json"))
        .then((r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined))
        .catch(() => undefined),
      materialsUrl
        ? fetch(materialsUrl)
            .then((r) => (r.ok ? (r.json() as Promise<PartMaterialOverridesMap>) : undefined))
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ])
      .then(([gltf, rigConfig, theatreState, loadedMaterials]) => {
        if (cancelled) return;
        const rig = buildAutoRig(gltf.scene, rigConfig);
        setAssets({ rig, theatreState, partMaterials: loadedMaterials });
        continueRender(handle);
      })
      .catch((err) => {
        console.error("[Scene3DStage] Failed to load 3D assets:", err);
        continueRender(handle);
      });

    return () => {
      cancelled = true;
    };
  }, [modelUrl, rigUrl, materialsUrl]);

  const theatreRig = useMemo(() => {
    if (!assets) return null;
    return createTheatreCameraRig(assets.theatreState);
  }, [assets]);

  // Synchronously apply material preset & deterministic pose BEFORE Three.js renders this frame
  if (assets) {
    const effectiveOverrides = partMaterials || assets.partMaterials;
    const presetKey = `${preset}:${effectiveOverrides ? JSON.stringify(effectiveOverrides) : ""}`;
    if (appliedPresetKeyRef.current !== presetKey) {
      applyMaterialPreset(assets.rig.root, preset, effectiveOverrides);
      appliedPresetKeyRef.current = presetKey;
    }
    const timeSec = typeof fixedTimeSec === "number" ? fixedTimeSec : frame / fps;
    assets.rig.root.position.set(modelOffsetX, 0, 0);
    assets.rig.setSkeletonVisible(skeletonVisible);
    assets.rig.applyAction(action, timeSec);

    if (camera instanceof THREE.PerspectiveCamera) {
      if (staticCamera) {
        camera.position.set(...staticCamera.position);
        if (staticCamera.fov) {
          camera.fov = staticCamera.fov;
          camera.updateProjectionMatrix();
        }
        camera.lookAt(...staticCamera.lookAt);
      } else if (theatreRig) {
        const pose = theatreRig.setTimelineFrame(frame, fps);
        camera.position.copy(pose.position);
        camera.fov = pose.fov;
        camera.updateProjectionMatrix();
        camera.lookAt(pose.lookAt.x + modelOffsetX * 0.5, pose.lookAt.y, pose.lookAt.z);
      }
    }
  }

  return (
    <>
      <hemisphereLight args={[0xfffaf0, 0x7b8196, 1.2]} />
      <directionalLight
        position={[2.4, 4.2, 3.2]}
        intensity={2.15}
        color={0xfff5e4}
        castShadow
        shadow-mapSize-width={1024}
        shadow-mapSize-height={1024}
      />
      <directionalLight position={[-3.0, 2.0, 1.8]} intensity={0.85} color={0xcde2ff} />
      <directionalLight position={[-1.2, 2.6, -2.8]} intensity={0.95} color={0xffd8b4} />

      {/* Ground shadow catcher */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[modelOffsetX, 0, 0]} receiveShadow>
        <circleGeometry args={[3.5, 48]} />
        <shadowMaterial opacity={0.22} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[modelOffsetX, 0.001, 0]}>
        <ringGeometry args={[0.54, 0.57, 64]} />
        <meshBasicMaterial color={0x3d405b} transparent opacity={0.2} side={THREE.DoubleSide} />
      </mesh>

      {assets && <primitive object={assets.rig.root} />}
    </>
  );
};

export const Scene3DStage: React.FC<Scene3DStageProps> = (props) => {
  const { width, height } = useVideoConfig();

  return (
    <ThreeCanvas
      width={width}
      height={height}
      shadows
      gl={{ antialias: true, alpha: true, preserveDrawingBuffer: true }}
      camera={{ position: [0, 1.0, 2.6], fov: 36, near: 0.05, far: 50 }}
      style={{ position: "absolute", inset: 0 }}
    >
      <StageContent {...props} />
    </ThreeCanvas>
  );
};
