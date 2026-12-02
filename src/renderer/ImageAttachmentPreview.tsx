import { useEffect, useRef, useState } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

export interface ImagePreviewItem { id: string; label: string }
type ImageLoader = (id: string) => Promise<string>;
type ImageResult = { url: string } | { error: string } | null;

function PreviewImage({ item, loadImage, onReselect }: {
  item: ImagePreviewItem;
  loadImage: ImageLoader;
  onReselect?: (id: string) => void;
}) {
  const [result, setResult] = useState<ImageResult>(null);
  useEffect(() => {
    let current = true;
    void loadImage(item.id).then(url => {
      if (current) setResult({ url });
    }).catch(error => {
      if (current) setResult({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => { current = false; };
  }, [item.id, loadImage]);

  if (!result) return <p className="image-preview-loading" role="status">正在读取附件…</p>;
  if ('error' in result) return <div className="image-preview-unavailable image-preview-slide">
    <Icon name="alert" size={22} />
    <strong>{item.label}</strong>
    <p className="inline-error" role="alert">{result.error}</p>
    {onReselect && <button type="button" className="button secondary image-preview-reselect" onClick={() => onReselect(item.id)}>重新选择</button>}
  </div>;
  return <img className="image-preview-slide" src={result.url} alt={item.label}
    onError={() => setResult({ error: '无法显示此图片。' })} />;
}

export function ImageAttachmentPreview({ images, initialId, loadImage, onClose, onReselect }: {
  images: readonly ImagePreviewItem[];
  initialId: string;
  loadImage: ImageLoader;
  onClose: () => void;
  onReselect?: (id: string) => void;
}) {
  const [index, setIndex] = useState(() => Math.max(0, images.findIndex(item => item.id === initialId)));
  const [direction, setDirection] = useState<-1 | 1>();
  const stage = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const item = images[index];
  if (!item) return null;

  function move(offset: -1 | 1) {
    const target = index + offset;
    if (target < 0 || target >= images.length) return;
    if (stage.current?.contains(document.activeElement) ||
        (target === 0 && document.activeElement === previous.current) ||
        (target === images.length - 1 && document.activeElement === next.current)) {
      stage.current?.focus({ preventScroll: true });
    }
    setDirection(offset);
    setIndex(target);
  }

  const multiple = images.length > 1;
  return <Dialog title={`预览 ${item.label}`} titleContent={<span title={item.label}>{item.label}</span>}
    className="image-preview-modal" initialFocus={stage} onClose={onClose}
    onKeyDown={event => {
      if (!multiple || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    }}
    headingActions={multiple && <div className="image-preview-navigation" role="group" aria-label="浏览图片附件">
      <span className="image-preview-count" role="status" aria-atomic="true" aria-label={`第 ${index + 1} 张，共 ${images.length} 张`}>
        {index + 1} / {images.length}
      </span>
      <button type="button" ref={previous} className="icon-button image-preview-previous" disabled={index === 0}
        aria-label="上一张" onClick={() => move(-1)}><Icon name="chevron" size={16} /></button>
      <button type="button" ref={next} className="icon-button" disabled={index === images.length - 1}
        aria-label="下一张" onClick={() => move(1)}><Icon name="chevron" size={16} /></button>
    </div>}>
    <div className="session-attachment-preview image-preview-stage" ref={stage} tabIndex={-1} aria-label={item.label}
      data-direction={direction === -1 ? 'previous' : direction === 1 ? 'next' : undefined}>
      <PreviewImage key={item.id} item={item} loadImage={loadImage} onReselect={onReselect} />
    </div>
  </Dialog>;
}
