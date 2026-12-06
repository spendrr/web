import { useId, useMemo, useState } from "react";
import { photoUrl, rememberPhotoSeen, wasPhotoSeen } from "../lib/names/photo";
import "./Avatar.css";
import { AVATAR_VIEWBOX, type AvatarShape } from "../lib/names/avatar";
import { friendSpec } from "../lib/names/avatarFriends";

// Abstract avatar drawn from a seed (see lib/avatar.ts). Purely decorative, so
// it is hidden from assistive tech: whatever it sits next to (a @handle, an
// address) is what carries the meaning.
//
// No <clipPath>: the outer <svg> already clips to its own viewport and the round
// shape comes from border-radius. The one id it does need is for the background
// gradient, made unique per instance so several avatars can share a page.

function renderShape(shape: AvatarShape, i: number) {
  switch (shape.kind) {
    case "circle":
      return <circle key={i} cx={shape.cx} cy={shape.cy} r={shape.r} fill={shape.fill} opacity={shape.opacity} />;
    case "ring":
      return (
        <circle
          key={i}
          cx={shape.cx}
          cy={shape.cy}
          r={shape.r}
          fill="none"
          stroke={shape.stroke}
          strokeWidth={shape.strokeWidth}
          opacity={shape.opacity}
        />
      );
    case "rect":
      return (
        <rect
          key={i}
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          rx={shape.rx}
          fill={shape.fill}
          transform={shape.rotate !== undefined ? `rotate(${shape.rotate} 50 50)` : undefined}
        />
      );
    case "ellipse":
      return (
        <ellipse
          key={i}
          cx={shape.cx}
          cy={shape.cy}
          rx={shape.rx}
          ry={shape.ry}
          fill={shape.fill}
          transform={shape.rotate !== undefined ? `rotate(${shape.rotate} 50 50)` : undefined}
        />
      );
    case "path":
      return <path key={i} d={shape.d} fill={shape.fill} opacity={shape.opacity} />;
  }
}

// Photos already shown since the app started: those appear at once, only a first
// load fades in.
const loadedPhotos = new Set<string>();

// With a `photo` the owner's picture replaces the drawing; a picture that fails
// to load falls back to it.
export default function Avatar({
  photo,
  ...props
}: {
  seed: string;
  size?: number;
  className?: string;
  photo?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!photo || failed === photo) return <DrawnAvatar {...props} />;
  const { size = 48, className } = props;
  return (
    <img
      key={photo}
      className={`${className ?? ""} avatar-photo${loadedPhotos.has(photo) || wasPhotoSeen(photo) ? "" : " is-loading"}`.trim()}
      // A cached picture paints with the rest of the row, not a frame later.
      decoding="sync"
      ref={(img) => {
        if (img?.complete && img.naturalWidth > 0) {
          loadedPhotos.add(photo);
          rememberPhotoSeen(photo);
          img.classList.remove("is-loading");
        }
      }}
      onLoad={(e) => {
        loadedPhotos.add(photo);
        rememberPhotoSeen(photo);
        e.currentTarget.classList.remove("is-loading");
      }}
      src={photoUrl(photo)}
      width={size}
      height={size}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(photo)}
      style={{ borderRadius: "50%", flexShrink: 0, display: "block", objectFit: "cover" }}
    />
  );
}

function DrawnAvatar({
  seed,
  size = 48,
  className,
}: {
  seed: string;
  size?: number;
  className?: string;
}) {
  // The character engine (avatarFriends.ts). The abstract v3 engine stays only
  // behind the Worker's plain PNG URL, which is cached as immutable.
  const spec = useMemo(() => friendSpec(seed), [seed]);
  // useId() returns something like ":r3:"; colons are legal in an id but awkward
  // inside url(#...), so they are dropped.
  const gradientId = `av${useId().replace(/:/g, "")}`;
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox={`0 0 ${AVATAR_VIEWBOX} ${AVATAR_VIEWBOX}`}
      aria-hidden="true"
      focusable="false"
      style={{ borderRadius: "50%", flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id={gradientId} gradientTransform={`rotate(${spec.background.angle} .5 .5)`}>
          <stop offset="0" stopColor={spec.background.from} />
          <stop offset="1" stopColor={spec.background.to} />
        </linearGradient>
      </defs>
      <rect width={AVATAR_VIEWBOX} height={AVATAR_VIEWBOX} fill={`url(#${gradientId})`} />
      {spec.shapes.map(renderShape)}
    </svg>
  );
}
