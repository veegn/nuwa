import { getProject, types, type ISheet, type ISheetObject } from "@theatre/core";
import * as THREE from "three";

export interface CameraPose {
  position: THREE.Vector3;
  lookAt: THREE.Vector3;
  fov: number;
}

export interface TheatreCameraRig {
  sheet: ISheet;
  durationSeconds: number;
  setTimelineFrame: (frame: number, fps: number) => CameraPose;
  setTimelineTime: (seconds: number) => CameraPose;
  applyToCamera: (camera: THREE.PerspectiveCamera, seconds: number) => CameraPose;
}

let projectCounter = 0;

/**
 * Create a deterministic Theatre.js Camera + LookAtTarget choreography rig.
 *
 * Driven by `sheet.sequence.position = frame / fps` so interactive Vite preview
 * and Remotion frame-by-frame video renders produce identical camera trajectories.
 */
export function createTheatreCameraRig(state?: Record<string, unknown>): TheatreCameraRig {
  const projectId = `NuwaHeroRig_${++projectCounter}`;
  const project = getProject(projectId, state ? { state } : undefined);
  const sheet = project.sheet("HeroCamera");

  const camObj: ISheetObject<{
    position: { x: number; y: number; z: number };
    lookAt: { x: number; y: number; z: number };
    fov: number;
  }> = sheet.object("Camera", {
    position: types.compound({
      x: types.number(0, { range: [-8, 8] }),
      y: types.number(1.02, { range: [0.1, 6] }),
      z: types.number(2.65, { range: [0.5, 10] }),
    }),
    lookAt: types.compound({
      x: types.number(0, { range: [-4, 4] }),
      y: types.number(0.72, { range: [0, 3] }),
      z: types.number(0, { range: [-4, 4] }),
    }),
    fov: types.number(36, { range: [18, 70] }),
  });

  const durationSeconds = 12;

  const sampleAt = (seconds: number): CameraPose => {
    const clamped = Math.max(0, Math.min(durationSeconds, seconds));
    sheet.sequence.position = clamped;
    const v = camObj.value;
    return {
      position: new THREE.Vector3(v.position.x, v.position.y, v.position.z),
      lookAt: new THREE.Vector3(v.lookAt.x, v.lookAt.y, v.lookAt.z),
      fov: v.fov,
    };
  };

  return {
    sheet,
    durationSeconds,
    setTimelineFrame: (frame: number, fps: number) => sampleAt(frame / fps),
    setTimelineTime: (seconds: number) => sampleAt(seconds),
    applyToCamera: (camera: THREE.PerspectiveCamera, seconds: number) => {
      const pose = sampleAt(seconds);
      camera.position.copy(pose.position);
      if (Math.abs(camera.fov - pose.fov) > 0.01) {
        camera.fov = pose.fov;
        camera.updateProjectionMatrix();
      }
      camera.lookAt(pose.lookAt);
      return pose;
    },
  };
}
