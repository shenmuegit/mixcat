import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ImageAttachmentPreview } from '../../ImageAttachmentPreview';
import type { ReviewCase } from '../types';
import './attachment-gallery-case.css';

type Artwork = {
  size: readonly [number, number];
  accent: string;
  layout: 'columns' | 'rows' | 'flow';
  labels: readonly [string, string, string];
  dark?: boolean;
};

type AttachmentSample = { id: string; label: string; artwork?: Artwork };

const attachments: readonly AttachmentSample[] = [
  {
    id: 'session-overview', label: '节点会话概览.png',
    artwork: { size: [960, 560], accent: '#7565c4', layout: 'columns', labels: ['待整理', '执行中', '已完成'] },
  },
  {
    id: 'mobile-layout', label: '移动端布局.png',
    artwork: { size: [460, 720], accent: '#377a9d', layout: 'rows', labels: ['任务记录', '节点消息', '项目附件'] },
  },
  { id: 'message-actions', label: '消息操作细节.png' },
  {
    id: 'workflow-canvas', label: '工作流画布.png',
    artwork: { size: [940, 520], accent: '#62c3a5', layout: 'flow', labels: ['收集需求', '整理方案', '确认交付'], dark: true },
  },
  {
    id: 'collection-results', label: '采集结果列表.png',
    artwork: { size: [800, 600], accent: '#4a7d50', layout: 'rows', labels: ['资料索引', '参考案例', '复核记录'] },
  },
  {
    id: 'activity-timeline', label: '运行时间线.png',
    artwork: { size: [560, 740], accent: '#e3ad73', layout: 'rows', labels: ['任务已加入', '节点开始运行', '生成复核记录'], dark: true },
  },
  {
    id: 'member-settings', label: '成员设置.png',
    artwork: { size: [650, 650], accent: '#926bb6', layout: 'rows', labels: ['项目负责人', '内容编辑', '设计复核'] },
  },
  {
    id: 'delivery-checklist', label: '交付检查表.png',
    artwork: { size: [740, 500], accent: '#497d8f', layout: 'columns', labels: ['原型', '资料', '验收'] },
  },
  {
    id: 'project-board', label: '项目状态看板.png',
    artwork: { size: [1000, 500], accent: '#b498f4', layout: 'columns', labels: ['下一步', '本周工作', '已通过'], dark: true },
  },
  {
    id: 'design-annotations', label: '设计标注.png',
    artwork: { size: [790, 590], accent: '#a05f51', layout: 'flow', labels: ['页面入口', '详情区域', '保存状态'] },
  },
];

const samples = [
  { heading: '多张图片', images: attachments },
  { heading: '单张图片', images: attachments.slice(0, 1), buttonLabel: '预览单张图片' },
];

function drawAttachment({ label, artwork }: AttachmentSample): string | undefined {
  if (!artwork) return;
  const { size: [width, height], accent, layout, labels, dark } = artwork;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return;

  const background = dark ? '#172131' : '#e5ebf2';
  const surface = dark ? '#232f42' : '#fbfcfe';
  const subtle = dark ? '#303d51' : '#edf1f6';
  const text = dark ? '#ecf0f9' : '#233046';
  const muted = dark ? '#b6c4d7' : '#4d5d74';

  const panel = (x: number, y: number, w: number, h: number, color: string, radius = 8) => {
    context.fillStyle = color;
    context.beginPath();
    context.roundRect(x, y, w, h, radius);
    context.fill();
  };
  const caption = (value: string, x: number, y: number, fontSize: number, color: string, maxWidth: number) => {
    context.fillStyle = color;
    context.font = `600 ${fontSize}px "Microsoft YaHei", "Segoe UI", sans-serif`;
    context.fillText(value, x, y, maxWidth);
  };

  context.fillStyle = background;
  context.fillRect(0, 0, width, height);
  panel(24, 24, width - 48, height - 48, surface, 16);
  panel(44, 44, 24, 24, accent, 6);
  caption('松径项目', 78, 63, 16, muted, width - 142);
  panel(44, 82, width - 88, 1, subtle, 0);
  caption(label.slice(0, -4), 44, 126, 28, text, width - 88);

  const left = 44;
  const top = 154;
  const contentWidth = width - left * 2;
  const contentHeight = height - top - 44;
  const gap = 12;
  const columnWidth = (contentWidth - gap * 2) / 3;

  if (layout === 'flow') {
    panel(left, top, contentWidth, contentHeight, subtle, 12);
    const stepWidth = (contentWidth - 64) / 3;
    const steps = labels.map((step, index) => ({
      label: step,
      x: left + 16 + index * (stepWidth + 16),
      y: top + (contentHeight - 62) * (index === 1 ? 0.32 : 0.68),
    }));
    context.strokeStyle = accent;
    context.lineWidth = 2;
    context.beginPath();
    for (const { x, y } of steps) context.lineTo(x + stepWidth / 2, y + 31);
    context.stroke();
    for (const step of steps) {
      panel(step.x, step.y, stepWidth, 62, surface);
      panel(step.x + 14, step.y + 27, 8, 8, accent, 4);
      caption(step.label, step.x + 30, step.y + 37, 16, text, stepWidth - 44);
    }
  } else {
    const columns = layout === 'columns';
    const cardWidth = columns ? columnWidth : contentWidth;
    const cardHeight = columns ? contentHeight : (contentHeight - gap * 2) / 3;
    labels.forEach((item, index) => {
      const x = columns ? left + index * (cardWidth + gap) : left;
      const y = columns ? top : top + index * (cardHeight + gap);
      panel(x, y, cardWidth, cardHeight, subtle, 12);
      panel(x + 16, y + 18, 8, 8, accent, 4);
      caption(item, x + 32, y + 28, 17, text, cardWidth - 48);
      const detailWidth = cardWidth - 32;
      const detailHeight = columns ? (cardHeight - 74) / 2 : cardHeight - 48;
      panel(x + 16, y + 39, detailWidth, detailHeight, surface, 6);
      panel(x + 26, y + 49, detailWidth * 0.47, 4, accent, 2);
      if (columns) panel(x + 16, y + detailHeight + 51, detailWidth, detailHeight, surface, 6);
    });
  }

  return canvas.toDataURL('image/png');
}

type OpenPreview = { imageId: string; images: readonly AttachmentSample[] };

function AttachmentGallery() {
  const [sources] = useState(() => new Map(attachments.map(image => [image.id, drawAttachment(image)] as const)));
  const [preview, setPreview] = useState<OpenPreview | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  const loadImage = useCallback(async (id: string) => {
    const source = sources.get(id);
    if (source) return source;
    throw new Error(id === 'message-actions' ? '示例文件已移除，无法读取。' : '无法生成样例图片。');
  }, [sources]);

  useLayoutEffect(() => {
    if (preview) return;
    opener.current?.focus();
    opener.current = null;
  }, [preview]);

  return (
    <div className="boardui-attachment-gallery">
      {samples.map(({ heading, images, buttonLabel }) => (
        <section key={heading} aria-label={heading}>
          <h2>{heading}</h2>
          <ul className="boardui-attachment-gallery__grid">
            {images.map(image => {
              const source = sources.get(image.id);
              return (
                <li key={image.id}>
                  <button
                    type="button"
                    className="boardui-attachment-gallery__attachment"
                    aria-label={buttonLabel ?? `预览 ${image.label}`}
                    aria-haspopup="dialog"
                    onClick={event => {
                      opener.current = event.currentTarget;
                      setPreview({ imageId: image.id, images });
                    }}
                  >
                    <span className="boardui-attachment-gallery__thumbnail">
                      {source ? <img src={source} alt="" /> : <span className="boardui-attachment-gallery__missing">文件不可用</span>}
                    </span>
                    <span className="boardui-attachment-gallery__filename" title={image.label}>{buttonLabel ?? image.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {preview && (
        <ImageAttachmentPreview
          images={preview.images}
          initialId={preview.imageId}
          loadImage={loadImage}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

export const attachmentGalleryCase: ReviewCase = {
  entryId: 65,
  caseId: 'carousel',
  title: '图片附件预览',
  render: () => <AttachmentGallery />,
};
