import type { ReactNode } from 'react';

// Logical mobile viewport recreated inside the miniature frame. The real app components
// render at their native (phone) sizes into a 360px-wide logical viewport, which we then
// scale down to fit the frame's screen surface — so proportions (font size vs. screen
// width, embed aspect, content density) match a real 390px-class phone instead of looking
// huge and sparse at native size inside a ~196px box.
const LOGICAL_WIDTH = 360;
// Content width of the screen div below, measured in-browser: w-[232px] frame - 2×7px
// border - 2×10px (p-2.5) - 2×1px (screen border) = 196px. If the frame width changes,
// re-measure (clientWidth of the h-[432px] div) and update this.
const SCREEN_INNER_WIDTH = 196;
const SCREEN_HEIGHT = 432;
const SCALE = SCREEN_INNER_WIDTH / LOGICAL_WIDTH;
// Logical height that, once scaled by SCALE, exactly fills the 432px screen surface.
const LOGICAL_HEIGHT = SCREEN_HEIGHT / SCALE;

// Glass device frame with a soft violet glow. `children` is the recreated screen surface.
export function PhoneFrame({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`mx-auto w-[232px] rounded-[32px] border-[7px] border-[#211c36] bg-[#0c0a14] p-2.5 shadow-[0_30px_80px_-24px_#8b5cf688] ${className ?? ''}`}
    >
      <div className="h-[432px] overflow-hidden rounded-[24px] border border-[#2a2440] bg-[#111018]">
        <div
          className="origin-top-left"
          style={{
            width: LOGICAL_WIDTH,
            height: LOGICAL_HEIGHT,
            transform: `scale(${SCALE})`,
          }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
