import { useEffect } from "react";

type MediaLightboxProps = {
  src: string;
  alt: string;
  onClose: () => void;
};

export function MediaLightbox({ src, alt, onClose }: MediaLightboxProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Shared photo preview"
      onClick={onClose}
    >
      <button
        type="button"
        className="lightbox-close"
        aria-label="Close photo preview"
        onClick={onClose}
      >
        ×
      </button>
      <img
        className="lightbox-image"
        src={src}
        alt={alt}
        onClick={(event) => event.stopPropagation()}
      />
    </div>
  );
}
