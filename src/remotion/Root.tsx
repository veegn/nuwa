import React from "react";
import { Composition, Still } from "remotion";
import { KnowledgeVideo, type KnowledgeVideoProps } from "./KnowledgeVideo";
import { VideoCover, type VideoCoverProps } from "./VideoCover";

const DEFAULT_VIDEO_PROPS: KnowledgeVideoProps = {};
const DEFAULT_COVER_PROPS: VideoCoverProps = {};

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="KnowledgeVideo"
        component={KnowledgeVideo}
        defaultProps={DEFAULT_VIDEO_PROPS}
        calculateMetadata={({ props }: { props: KnowledgeVideoProps }) => {
          const acts = props.storyboard?.acts;
          const totalFrames =
            acts && acts.length > 0
              ? acts.reduce((acc: number, a) => acc + Math.max(60, a.durationFrames || 120), 0)
              : 360;
          return { durationInFrames: totalFrames };
        }}
        durationInFrames={360}
        fps={30}
        width={1920}
        height={1080}
      />
      <Still
        id="VideoCover16x9"
        component={VideoCover}
        defaultProps={DEFAULT_COVER_PROPS}
        width={1920}
        height={1080}
      />
      <Still
        id="VideoCover9x16"
        component={VideoCover}
        defaultProps={DEFAULT_COVER_PROPS}
        width={1080}
        height={1920}
      />
    </>
  );
};
