import { memo } from "react";

export const Avatar = memo(function Avatar({ src, alt }: { src: string; alt: string }) {
  return <img className="avatar" src={src} alt={alt} />;
});
