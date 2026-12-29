import { useMemo, useState } from "react";
import { photoUrl, rememberPhotoSeen, wasPhotoSeen } from "../lib/names/photo";
import "./Avatar.css";
import { AVATAR_VIEWBOX } from "../lib/names/avatar";
import { animalSpec } from "../lib/names/avatarAnimals";
import { useDarkTheme } from "../lib/ui/theme";

// Avatar drawn from a seed (see lib/names/avatarAnimals.ts). Purely decorative, so
// it is hidden from assistive tech: whatever it sits next to (a @handle, an
// address) is what carries the meaning.
//
// No <clipPath>: the outer <svg> already clips to its own viewport and the round
// shape comes from border-radius.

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
  // Only for a picture of the app that is always light; otherwise the theme on screen.
  dark?: boolean;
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
  dark,
}: {
  seed: string;
  size?: number;
  className?: string;
  dark?: boolean;
}) {
  const darkOnScreen = useDarkTheme();
  const inDark = dark ?? darkOnScreen;
  // The older engines stay only behind the Worker's older PNG URLs, which are cached as immutable.
  const spec = useMemo(() => animalSpec(seed, inDark), [seed, inDark]);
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
      <rect width={AVATAR_VIEWBOX} height={AVATAR_VIEWBOX} fill={spec.background} />
      {spec.shapes.map((shape, i) =>
        shape.kind === "circle" ? (
          <circle key={i} cx={shape.cx} cy={shape.cy} r={shape.r} fill={shape.fill} />
        ) : (
          <path key={i} d={shape.d} fill={shape.fill} />
        ),
      )}
    </svg>
  );
}
