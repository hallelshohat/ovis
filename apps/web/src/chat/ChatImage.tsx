import { useContext, useEffect, useRef, useState } from "react";
import { MarkdownImageOpenContext, ReservedImage } from "../components/Markdown.tsx";
import { useT } from "../lib/i18n.ts";
import type { ChatPicture } from "./imageSources.ts";
import { getTransport } from "../lib/transport.ts";

export function ChatImage({ image, interactive = true }: { image: ChatPicture; interactive?: boolean | undefined }) {
  return <Thumbnail key={image.src} image={image} interactive={interactive} />;
}

export function ChatImageGallery({ images }: { images: Iterable<ChatPicture> }) {
  const pictures = Array.from(images);
  if (pictures.length === 0) return null;
  return <span className="next-chat-image-gallery">
    {pictures.map((image) => <ChatImage key={image.src} image={image} />)}
  </span>;
}

function Thumbnail({ image, interactive }: { image: ChatPicture; interactive: boolean }) {
  const t = useT();
  const open = useContext(MarkdownImageOpenContext);
  const box = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(() => getTransport().kind === "native");
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (near || box.current === null) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [near]);
  const picture = <ReservedImage src={near ? image.src : null} alt={image.name} failureLabel={image.sourceLabel} className="next-chat-image" slot
    onDecoded={() => setLoaded(true)} onError={() => setFailed(true)} />;
  return <span className="next-chat-image-box" ref={box} data-failed={failed || undefined} title={failed ? image.sourceLabel ?? image.name : undefined}>
    {interactive && open !== null
      ? <button type="button" className="next-chat-image-open" aria-label={image.name} title={t("Open image")} disabled={!loaded || failed}
        onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); open(image); }}>{picture}</button>
      : picture}
  </span>;
}
